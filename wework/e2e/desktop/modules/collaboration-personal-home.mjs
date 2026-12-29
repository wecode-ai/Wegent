import { homeAction, homeTabs, standInTab } from './collaboration-sidebar-navigation.mjs'
import { inCollaborationSidebar } from './workspace-flows.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { openIssueLinkedTasks } from './issue-linked-tasks.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import assert from 'node:assert/strict'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const HOME_TASK_PROMPT = 'Personal home start work'
const HOME_TASK_RESULT = 'Personal home task complete'
const HOME_ISSUE_TITLE = '首页任务执行验证'

export async function selectHomeStatus(control, region, status) {
  const filter = '[data-testid="personal-home-filter"]'
  const visible = { visible: true, timeoutMs: 3000 }
  await control.command('clickWhenEnabled', `${region} ${filter}`, visible)
  const option = `[role="menuitemradio"][data-testid="personal-home-filter-${status}"]`
  await control.command('clickWhenEnabled', option, visible)
  await control.command(
    'waitFor',
    `${region}[aria-busy="false"] ${filter}[data-value="${status}"]`,
    { visible: true, timeoutMs: 5000 }
  )
}

/** Reuse the paged My work list after its narrow-window checks. */
export async function verifyPersonalHomeStickyToolbar(control, region) {
  await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width: 1440, height: 760 }),
  })
  const scopes = ['assigned', 'participating', 'created'].map(
    scope => `personal-home-scope-${scope}`
  )
  const filterIds = [...scopes, 'personal-home-filter', 'personal-home-sort']
  const selectors = [
    region,
    ...['search', 'toggle-create', 'toggle-sidebar'].map(homeAction),
    ...filterIds.map(id => `${region} [data-testid="${id}"]`),
  ].join(', ')
  const firstResult = `${region} :is([data-personal-home-group-key]:first-child > section > h3, [data-testid="personal-home-empty"], [data-testid="personal-home-no-matches-yet"])`
  // Portal actions precede the scroll region in DOM order. Identify controls by ID.
  const measure = async (checkResult = false) => {
    const metrics = JSON.parse(
      await control.command(
        'getElementMetrics',
        checkResult ? selectors + ', ' + firstResult : selectors,
        {
          value: JSON.stringify({ attributeNames: ['data-testid', 'aria-pressed'] }),
        }
      )
    ).filter(item => item.width > 0)
    const id = item => item.attributes['data-testid']
    // Results follow both toolbars in document order, including an empty state.
    const result = checkResult ? metrics.pop() : undefined
    const list = metrics.find(item => id(item) === 'personal-home-items-region')
    const filters = metrics.filter(item => filterIds.includes(id(item)))
    const actions = metrics.filter(item => item !== list && !filters.includes(item))
    return { list, actions, filters, result }
  }
  const row = (items, count) =>
    items.length === count &&
    items.every(
      (item, i) =>
        item.hitTestVisible &&
        (!i || items[i - 1].right <= item.left) &&
        Math.abs(item.top + item.bottom - items[0].top - items[0].bottom) <= 2
    )
  const filterRow = filters =>
    row(filters, filterIds.length) &&
    filters.every((item, i) => item.attributes['data-testid'] === filterIds[i]) &&
    scopes.every((_, i) => filters[i].attributes['aria-pressed'] === String(i === 0))
  const expanded = ({ list, actions, filters }) =>
    list?.viewportWidth === 1440 &&
    list.scrollHeight > list.clientHeight + 200 &&
    list.scrollTop === 0 &&
    row(actions, 3) &&
    filterRow(filters) &&
    filters[0].top >= actions[0].bottom
  const initial = await waitForValue(
    measure,
    expanded,
    'My work must open with two interactive toolbar rows on desktop',
    5000
  )
  const docked = initial.actions[0].bottom <= initial.list.top
  const pinned = ({ list, actions, filters }) =>
    list &&
    row(actions, 3) &&
    filterRow(filters) &&
    filters.every(item => item.top >= list.top) &&
    filters[0].top < list.top + actions[0].height &&
    (docked
      ? actions.every(
          (item, i) => item.bottom <= list.top && Math.abs(item.top - initial.actions[i].top) <= 1
        )
      : actions.every(item => item.top >= list.top) &&
        row([...filters, ...actions], filterIds.length + 3))
  await control.command('scrollToRatioAsUser', region, { value: '0.5' })
  const scrolled = await waitForValue(
    measure,
    metrics => pinned(metrics) && metrics.list.scrollTop > 0,
    'Filters and home actions must remain pinned and unobstructed while scrolling',
    5000
  )
  // With a docked title and closed composer the list starts at offset zero.
  const pinnedOffset = initial.filters[0].top - scrolled.filters[0].top
  for (const status of ['completed', 'open']) {
    await selectHomeStatus(control, region, status)
    await waitForValue(
      () => measure(true),
      metrics =>
        pinned(metrics) &&
        metrics.result?.visible &&
        metrics.result.top >= metrics.filters[0].bottom &&
        metrics.result.bottom <= metrics.list.bottom &&
        Math.abs(metrics.list.scrollTop - pinnedOffset) <= 1 &&
        Math.abs(metrics.filters[0].top - scrolled.filters[0].top) <= 1,
      `Switching to ${status} must keep the toolbar pinned above the first result`,
      5000
    )
  }
  await control.command('scrollToRatioAsUser', region, { value: '0' })
  await waitForValue(measure, expanded, 'Returning to the top must restore both toolbar rows', 5000)
}

/** Only the model boundary is simulated; Issue, binding and execution remain real. */
export async function handlePersonalHomeModel(request, response, url) {
  if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
    return false
  const body = await readRequestBody(request)
  const text = JSON.stringify(body.input ?? [])
  if (!text.includes(HOME_TASK_PROMPT)) return false
  assert.ok(body.model, 'The Tasks composer must preserve the selected model')
  const generatingTitle = text.includes('适合作为任务标题')
  if (!generatingTitle)
    assert.match(text, /Issue/i, 'The task must reach the model with its real Issue context')
  const id = `personal-home-${Date.now()}`
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.end(
    createSse([
      responseCreated(id),
      assistantMessage(generatingTitle ? HOME_ISSUE_TITLE : HOME_TASK_RESULT),
      responseCompleted(id),
    ])
  )
  return true
}

/** Uses the shared-core scenario's real project, Issue and Executor fixtures. */
export async function verifyCollaborationPersonalHome(
  control,
  { scoped, project, issue, cloudAvailable = true }
) {
  await control.command(
    'click',
    inCollaborationSidebar('[data-testid="collaboration-primary-home"]')
  )
  await control.command('waitFor', scoped('[data-testid="personal-home"]'))
  // Assistance keeps the in-progress Issue assigned to the viewer, outside Following.
  await control.command('click', scoped('[data-testid="personal-home-scope-assigned"]'))
  await control.command(
    'waitFor',
    scoped('[data-testid="personal-home-scope-assigned"][aria-pressed="true"]')
  )
  await control.command('waitFor', scoped(`[data-testid="personal-home-project-${project.id}"]`))
  await control.command('waitFor', scoped(`[data-testid="personal-home-issue-${issue.id}"]`), {
    text: issue.title,
  })
  await control.command('waitFor', scoped(`[data-testid="cloud-todo-card-assignee-${issue.id}"]`))
  await control.command('waitFor', scoped('[data-testid="personal-home-work-list"]'))
  for (const order of ['assignment', 'activity', 'priority', 'attention']) {
    await control.command('fill', scoped('[data-testid="personal-home-sort"]'), { value: order })
    await control.command(
      'waitFor',
      scoped('[data-testid="personal-home-items-region"][aria-busy="false"]')
    )
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          scoped('[data-testid="personal-home-items-region"] [role="alert"]')
        )
      ),
      cloudAvailable ? 0 : 1,
      cloudAvailable
        ? `Both stores must load successfully with ${order} ordering`
        : `Unavailable cloud must remain visible without blocking local ${order} ordering`
    )
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          scoped(`[data-testid="personal-home-issue-${issue.id}"]`)
        )
      ),
      1,
      'The local Issue remains available after every ordering request'
    )
  }
  const home = scoped('[data-testid="personal-home"]')
  await openPersonalHomeComposer(control, home)
  await control.command(
    'waitFor',
    `${home} [data-testid="personal-home-create"] [data-testid="personal-home-record-mode"][aria-selected="true"]`,
    { visible: true }
  )
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        scoped('[data-testid="collaboration-issue-workspace"]')
      )
    ),
    1,
    'Opening creation on My work must show exactly one inline recording composer'
  )
  await control.command('click', scoped(`[data-testid="personal-home-issue-${issue.id}"]`))
  await control.command('waitFor', scoped('[data-testid="work-item-context-panel"]'))
  await control.command('waitFor', scoped('[data-testid="personal-home"]'))
  await control.command(
    'waitFor',
    `${homeTabs} [data-testid="personal-home-tab-${issue.id}"][aria-selected="true"]`
  )
  const start = scoped(
    '[data-testid="issue-persistent-task-action"] [data-testid="cloud-todo-personal-task-start"]'
  )
  await control.command('waitFor', start, { visible: true, timeoutMs: 10_000 })
  await control.command('clickWhenEnabled', start)
  await control.command(
    'waitFor',
    scoped('[data-testid="issue-conversation-drawers"][data-has-conversation="true"]')
  )
  await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'))
  await control.command(
    'waitFor',
    scoped('[data-testid="issue-conversation-drawers"][data-has-conversation="false"]')
  )
  await control.command(
    'waitFor',
    `${homeTabs} [data-testid="personal-home-tab-${issue.id}"][aria-selected="true"]`
  )
  await control.command('click', standInTab)
  await control.command('waitFor', scoped('[data-testid="personal-home-work-list"]'))
  await control.command(
    'click',
    `${homeTabs} [data-testid="personal-home-tab-${issue.id}-close-button"]`
  )
}

/** Reopening the workbench can restore an expanded draft or mount a new, collapsed home. */
export async function openPersonalHomeComposer(control, home) {
  const toggle = homeAction('toggle-create')
  await control.command('waitFor', toggle)
  if ((await control.command('getAttribute', toggle, { value: 'aria-expanded' })) === 'false') {
    await control.command('scrollIntoView', toggle)
    await control.command('clickWhenEnabled', toggle, { visible: true })
  }
  await control.command('waitFor', `${toggle}[aria-expanded="true"]`)
  await control.command('waitFor', `${home} [data-testid="personal-home-create"]:not([hidden])`, {
    visible: true,
  })
}

export async function verifyPersonalHomeComposerToggle(control, home) {
  const toggle = homeAction('toggle-create')
  const panel = `${home} [data-testid="personal-home-create"]`
  await control.command('waitFor', `${toggle}[aria-expanded="false"]`, { visible: true })
  await control.command('waitFor', `${panel}[hidden]`)
  await control.command('waitFor', panel, { visible: false })
  const target = await control.command('getAttribute', toggle, { value: 'aria-controls' })
  assert.ok(target, 'The create control must identify its composer')
  assert.equal(await control.command('getAttribute', panel, { value: 'id' }), target)
  await openPersonalHomeComposer(control, home)
  await control.command('waitFor', `${panel} [data-testid="personal-home-record-mode"]`, {
    visible: true,
  })
  await control.command('clickWhenEnabled', toggle)
  await control.command('waitFor', `${toggle}[aria-expanded="false"]`)
  await control.command('waitFor', panel, { visible: false })
}

/** Recording stays inline on the personal collaboration home. */
export async function openCollaborationIssueCreation(control, scoped) {
  await control.command(
    'click',
    inCollaborationSidebar('[data-testid="collaboration-primary-home"]')
  )
  const home = scoped('[data-testid="personal-home"]')
  await openPersonalHomeComposer(control, home)
  const recordingMode = `${home} [data-testid="personal-home-record-mode"]`
  const firstIssue = `${home} [data-testid="collaboration-first-issue-starter"]`
  await control.command('waitFor', `${recordingMode}, ${firstIssue}`, { visible: true })
  if (Number(await control.command('getElementCount', recordingMode)) > 0) {
    await control.command('clickWhenEnabled', recordingMode)
    await control.command('waitFor', `${recordingMode}[aria-selected="true"]`, { visible: true })
  } else {
    await control.command('waitFor', firstIssue, { visible: true })
  }
}

/** Start work once using the full Tasks composer and an automatically linked Issue. */
export async function verifyPersonalHomeStartWork(control, { scoped, project, viewerId }) {
  assert.ok(viewerId != null, 'Start-work coverage needs the project viewer identity')
  const userId = Number(viewerId)
  const previous = await requestExecutor(
    control,
    'runtime.stand_in.personal.get',
    { userId },
    10_000
  )
  const template = standInRoleFixture(previous.executionDeviceId)
  await requestExecutor(
    control,
    'runtime.stand_in.personal.save',
    {
      userId,
      settings: {
        ...previous,
        roles: ['review', 'development'].map(id => ({
          ...template,
          id: `home-personal-${id}`,
          name: `Home ${id}`,
          enabled: true,
          handlingPolicy: {
            automatic: true,
            askBeforeAct: true,
            immediate: false,
          },
          collaboration: {
            enabled: true,
            allProjects: false,
            excludedProjects: [],
            tags: [],
            projects: [{ id: String(project.id), store: userId === 0 ? 'local' : 'cloud' }],
          },
        })),
      },
    },
    10_000
  )
  try {
    await verifyPersonalHomeStartWorkWithAssistants(control, { scoped, project, viewerId })
  } finally {
    const current = await requestExecutor(
      control,
      'runtime.stand_in.personal.get',
      { userId },
      10_000
    )
    await requestExecutor(
      control,
      'runtime.stand_in.personal.save',
      {
        userId,
        settings: { ...previous, version: current.version },
      },
      10_000
    )
  }
}

async function verifyPersonalHomeStartWorkWithAssistants(control, { scoped, project, viewerId }) {
  await openCollaborationIssueCreation(control, scoped)
  await control.command('click', scoped('[data-testid="collaboration-issue-project-trigger"]'))
  await control.command('click', `[data-testid="collaboration-issue-project-${project.id}"]`)
  await control.command('click', scoped('[data-testid="personal-home-new-issue"]'))
  const title = `${HOME_TASK_PROMPT} ${Date.now()}`
  await control.command('fill', scoped('[data-testid="personal-home-task-content"]'), {
    value: title,
  })
  await control.command('clickWhenEnabled', scoped('[data-testid="personal-home-start-task"]'))
  await control.command('waitFor', scoped('[data-testid="personal-home"]'))
  await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'))
  assert.equal(
    Number(await control.command('getElementCount', `${homeTabs} [role="tab"]`)),
    2,
    'The assistant stays fixed beside a single Issue detail'
  )
  await control.command(
    'waitFor',
    scoped('[data-testid="issue-conversation-drawers"][data-has-conversation="true"]')
  )
  await control.command('waitFor', scoped('[data-testid="ai-chat-modal"]'), {
    text: HOME_TASK_RESULT,
  })
  await waitForValue(
    () => control.command('getValueWhenReady', scoped('[data-testid="cloud-todo-detail-title"]')),
    value => value === HOME_ISSUE_TITLE,
    'The generated task title must be persisted back to its new Issue',
    10_000
  )
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        scoped('[data-testid="collaboration-issue-workspace"]')
      )
    ),
    1,
    'Starting work keeps the composer and Issue list on the home page'
  )
  await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'))
  await control.command(
    'waitFor',
    scoped('[data-testid="issue-conversation-drawers"][data-has-conversation="false"]')
  )
  await openIssueLinkedTasks(control, scoped)
  const linkedTask = scoped(
    '[data-testid="cloud-todo-task-list"] [data-testid^="cloud-todo-open-task-conversation-"]'
  )
  await control.command('waitFor', linkedTask)
  assert.equal(
    Number(await control.command('getElementCount', linkedTask)),
    1,
    'Starting work once must persist exactly one linked task'
  )
  const observationEnds = Date.now() + 11_000
  await waitForValue(
    async () => {
      assert.equal(
        (
          await control.command(
            'getText',
            scoped('[data-testid="cloud-todo-execution-task-count"]')
          )
        ).trim(),
        '1',
        'Automatic assistant intake must not reserve additional tasks for personal work'
      )
      return Date.now()
    },
    now => now >= observationEnds,
    'Observe a complete automatic intake interval',
    15_000
  )
  await control.command('click', linkedTask)
  await control.command(
    'waitFor',
    scoped('[data-testid="work-item-task-chat-panel"][aria-busy="false"]')
  )
  await control.command('waitFor', scoped('[data-testid="ai-chat-modal"]'), {
    text: HOME_TASK_RESULT,
  })
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        scoped('[data-testid="ai-chat-modal"] [data-testid="runtime-transcript-error"]')
      )
    ),
    0,
    'Reopening the linked task must load its real conversation without a history error'
  )
  await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'))
  const selectedTab = await control.command(
    'getAttribute',
    `${homeTabs} [data-testid^="personal-home-tab-"][aria-selected="true"]`,
    { value: 'data-testid' }
  )
  assert.ok(selectedTab.startsWith('personal-home-tab-'))
  const issueId = selectedTab.slice('personal-home-tab-'.length)
  await control.command('waitFor', scoped(`[data-testid="personal-home-issue-${issueId}"]`), {
    text: HOME_ISSUE_TITLE,
  })
  await control.command(
    'waitFor',
    scoped(`[data-testid^="personal-home-task-${issueId}-"][data-execution-state="succeeded"]`)
  )
  assert.equal(
    await control.command('getValue', scoped('[data-testid="cloud-todo-detail-assignee"]')),
    `user:${viewerId}`,
    'Starting my task must assign the Issue to the current user'
  )
  await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
}
