import { openProjectScopeDetails } from './stand-in-flows.mjs'
import assert from 'node:assert/strict'
import { requestExecutor } from './executor-rpc.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'
import { openConnectionTypePicker } from './stand-in-flows.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'
import { fixtureAssistantRequest } from './stand-in-onboarding-fixture.mjs'

const id = testId => `[data-testid="${testId}"]`
const dingtalk = name => id(`stand-in-dingtalk-${name}`)
const provider = '@wegent/dsh-connection-dingtalk/dingtalk'
const previousProfile = 'previous-dingtalk-account'
const selectedSources = primary =>
  primary.connections?.filter(
    row => row.providerId === provider && row.profile !== previousProfile
  ) ?? []
const panel = id('stand-in-primary-profile')

async function enterSource(control, source) {
  await control.command('clickWhenEnabled', id(`stand-in-add-${source}-connection`))
}

async function openConnections(control) {
  await openStandInSettings(control)
  await control.command('clickWhenEnabled', id('stand-in-primary-connections-open'))
  await openConnectionTypePicker(control)
}

async function choose(control, name, value) {
  await control.command('clickWhenEnabled', id(name))
  await control.command('clickWhenEnabled', id(`${name}-${value}`))
}

async function saveScope(control, list) {
  await control.command('clickWhenEnabled', id('stand-in-primary-save'))
  await control.command('waitFor', id('stand-in-path-scope'), { visible: false })
  await control.command('waitFor', list)
}

async function save(control) {
  const scope = id('stand-in-path-scope')
  const fromScope = (await control.command('getElementCount', scope)) !== '0'
  if (fromScope) {
    await saveScope(control, dingtalk('add-scope'))
    await control.command('clickWhenEnabled', id('stand-in-primary-profile-close'))
  } else await control.command('clickWhenEnabled', id('stand-in-primary-save'))
  await control.command('waitFor', panel, { visible: false })
}

async function verifyScheduleEditor(control, userId, options) {
  const rpc = (method, params) => requestExecutor(control, method, params, options.uiTimeoutMs)
  const name = 'Review open project work'
  const accountRequest = async (method, body) => {
    const response = await fixtureAssistantRequest(options.cloud, options.assistantOwnerToken, {
      method,
      body,
      timeoutMs: options.uiTimeoutMs,
    })
    assert.ok(response.assistant, 'Assistant calendar setup requires the fixture owner account')
    return response.assistant
  }
  const calendarPolicy = account =>
    account.definitions.find(definition => definition.roleId === '@primary').settings.calendarPolicy
  const account = await accountRequest('GET')
  const definitions = account.definitions.map(definition => ({
    roleId: definition.roleId,
    name: definition.team.metadata.displayName ?? '',
    prompt: definition.ghost.spec.systemPrompt,
    ...(definition.roleId === '@primary'
      ? {
          settings: {
            ...definition.settings,
            calendarPolicy: { automatic: false, askBeforeAct: false },
          },
        }
      : {}),
  }))
  const paused = await accountRequest('PATCH', {
    revision: account.revision,
    desired: { definitions },
  })
  assert.equal(calendarPolicy(paused).automatic, false)
  await reloadMainWindow(control, 'The assistant should read the saved paused schedule policy')
  await control.command('clickWhenEnabled', id('personal-stand-in-button'))
  await control.command('clickWhenEnabled', id('stand-in-primary-open'))
  let schedule
  try {
    await openConnections(control)
    await control.command('clickWhenEnabled', id('stand-in-time-connections'))
    await control.command('waitFor', id('stand-in-calendar-connection'))
    const resume = id('stand-in-calendar-resume')
    await control.command('waitFor', resume)
    await options.captureScreenshot(control, 'connection-calendar-paused.png', panel)
    await control.command('clickWhenEnabled', resume)
    await control.command('clickWhenEnabled', id('stand-in-calendar-policy-ask-before-act'))
    const pending = calendarPolicy(await accountRequest('GET'))
    assert.equal(pending.automatic, false, 'Resuming scheduled work stays in the draft until save')
    await save(control)
    const saved = calendarPolicy(await accountRequest('GET'))
    assert.equal(saved.automatic, true)
    assert.equal(saved.askBeforeAct, true)
    await openConnections(control)
    await control.command('clickWhenEnabled', id('stand-in-time-connections'))
    await control.command('waitFor', resume, { visible: false })
    await options.captureScreenshot(control, 'connection-calendar-list.png', panel)
    await control.command('clickWhenEnabled', id('create-automation-button'))
    await control.command('fill', id('automation-name-input'), { value: name })
    await control.command('fill', id('automation-prompt-input'), {
      value: 'Summarize outstanding project work.',
    })
    await control.command('clickWhenEnabled', id('automation-repeat-menu'))
    await control.command('clickWhenEnabled', id('automation-repeat-menu-option-one_time'))
    await control.command('waitFor', id('automation-execute-at-input'))
    const executeAt = await control.command('getValue', id('automation-execute-at-input'))
    await control.command('waitFor', id('stand-in-primary-save'), { visible: false })
    await options.captureScreenshot(control, 'connection-calendar-create.png', panel)
    await control.command('clickWhenEnabled', id('automation-save-button'))
    await control.command('waitFor', id('automation-list-pane'), { text: name })
    schedule = (await rpc('runtime.automations.list', {})).items.find(item => item.name === name)
    assert.ok(schedule, 'Saving the schedule must persist a real automation')
    assert.deepEqual(schedule.taskRequest.standInOwner, { userId, roleId: '@primary' })
    assert.equal(schedule.schedule.type, 'one_time')
    assert.equal(Date.parse(schedule.schedule.execute_at), Date.parse(executeAt))
    const item = id(`automation-open-${schedule.id}`)
    await control.command('clickWhenEnabled', item)
    await control.command('waitFor', id('automation-prompt-input'))
    await control.command('waitFor', id('stand-in-primary-save'), { visible: false })
    assert.equal(await control.command('getValue', id('automation-execute-at-input')), executeAt)
    await options.captureScreenshot(control, 'connection-calendar-reopened.png', panel)
    await control.command('waitFor', id('stand-in-path-scope'), { text: '定时安排' })
    await control.command('clickWhenEnabled', id('stand-in-connections-back'))
    await control.command('waitFor', id('automation-list-pane'), { text: name })
    await control.command('waitFor', id('stand-in-path-scope'), { visible: false })

    const updatedName = 'Review outstanding project work'
    await control.command('clickWhenEnabled', item)
    await control.command('fill', id('automation-name-input'), { value: updatedName })
    await control.command('clickWhenEnabled', id('automation-save-button'))
    await control.command('waitFor', item, { text: updatedName })
    const getSchedule = async () =>
      (await rpc('runtime.automations.get', { automationId: schedule.id })).automation
    const updated = await getSchedule()
    assert.equal(updated.name, updatedName)
    assert.deepEqual(updated.schedule, schedule.schedule)
    assert.deepEqual(updated.taskRequest.standInOwner, schedule.taskRequest.standInOwner)
    await options.captureScreenshot(control, 'connection-calendar-updated.png', panel)

    await control.command('clickWhenEnabled', item)
    const confirmDeletion = async () => {
      await control.command('clickWhenEnabled', id(`automation-detail-actions-${schedule.id}`))
      await control.command('clickWhenEnabled', id('automation-detail-delete'))
      await control.command('waitFor', id('confirmation-request-dialog'), {
        text: `删除定时安排「${updatedName}」？`,
      })
    }
    await confirmDeletion()
    await options.captureScreenshot(control, 'connection-calendar-delete-confirmation.png')
    await control.command('clickWhenEnabled', id('confirmation-request-cancel'))
    await control.command('waitFor', id('confirmation-request-dialog'), { visible: false })
    assert.equal((await getSchedule()).name, updatedName)
    await confirmDeletion()
    await control.command('clickWhenEnabled', id('confirmation-request-confirm'))
    await control.command('waitFor', id('automation-detail-panel'), { visible: false })
    await control.command('waitFor', item, { visible: false })
    assert.ok(
      !(await rpc('runtime.automations.list', {})).items.some(row => row.id === schedule.id)
    )
    schedule = undefined
    await options.captureScreenshot(control, 'connection-calendar-deleted.png', panel)
    await control.command('clickWhenEnabled', id('stand-in-primary-cancel'))
  } finally {
    if (schedule) await rpc('runtime.automations.delete', { automationId: schedule.id })
  }
}

export async function seedPreviousDingTalkScope(control, userId, settings, uiTimeoutMs) {
  const previousScope = {
    providerId: provider,
    profile: previousProfile,
    kind: 'direct',
    id: '*',
    name: 'Previous account',
    scope: 'all',
    policy: { automatic: true, immediate: true, askBeforeAct: true },
  }
  await requestExecutor(
    control,
    'runtime.stand_in.personal.save',
    {
      userId,
      settings: {
        ...settings,
        primary: {
          enabled: false,
          prompt: '',
          preferences: '',
          ...settings.primary,
          connections: [...(settings.primary?.connections ?? []), previousScope],
        },
      },
    },
    uiTimeoutMs
  )
}

export async function verifyPrimaryDingTalkConnections(control, userId, fixture, options) {
  const { uiTimeoutMs, captureScreenshot, project, secondProject } = options
  const load = () =>
    requestExecutor(control, 'runtime.stand_in.personal.get', { userId }, uiTimeoutMs)
  await fixture.setAuthState('scoped-ready')
  await control.command('clickWhenEnabled', id('stand-in-primary-open'))
  await openConnections(control)

  await enterSource(control, 'projects')
  await openProjectScopeDetails(control)
  await control.command('waitFor', id('stand-in-path-scope'), { text: '项目和独立事项' })
  await control.command('clickWhenEnabled', id('stand-in-independent-issues'))
  await control.command('waitFor', `${id('stand-in-independent-issues')}[aria-checked="true"]`)
  await captureScreenshot(control, 'connection-projects-add-scope.png', panel)
  const projectList = id('stand-in-project-add-scope')
  await saveScope(control, projectList)
  await control.command('waitFor', id('stand-in-project-open-scope-includeIndependentIssues'))
  await control.command('waitFor', id('stand-in-project-open-scope-projects'), { visible: false })
  await control.command(
    'clickWhenEnabled',
    id('stand-in-project-open-scope-includeIndependentIssues')
  )
  await control.command('waitFor', id('stand-in-path-scope'), { text: '独立事项' })
  await choose(control, 'stand-in-project-independentTrigger', 'both')
  await choose(control, 'stand-in-project-independentCommentMode', 'following')
  await control.command('clickWhenEnabled', id('stand-in-source-tags-toggle'))
  await control.command('fill', id('stand-in-connection-tags-input'), { value: 'independent-qa' })
  await control.command('press', id('stand-in-connection-tags-input'), { key: 'Enter' })
  await control.command('waitFor', id('stand-in-connection-tags-tag-independent-qa'))
  await saveScope(control, projectList)
  await openProjectScopeDetails(control)
  await control.command('waitFor', `${id('stand-in-independent-issues')}[aria-checked="true"]`)
  await control.command('fill', id('stand-in-search-project-scope'), { value: project.name })
  const selectedProject = id(`stand-in-connect-project-${project.id}`)
  await control.command('clickWhenEnabled', selectedProject)
  await control.command('waitFor', `${selectedProject}[aria-checked="true"]`)
  await choose(control, 'stand-in-project-projectTrigger', 'mention')
  await choose(control, 'stand-in-project-projectCommentMode', 'all')
  const tagToggle = id('stand-in-source-tags-toggle')
  if ((await control.command('getAttribute', tagToggle, { value: 'aria-expanded' })) === 'false') {
    await control.command('clickWhenEnabled', tagToggle)
  }
  await control.command('waitFor', id('stand-in-project-tag-scope'), { text: project.name })
  await control.command('waitFor', id('stand-in-connection-tags-tag-independent-qa'), {
    visible: false,
  })
  await control.command('fill', id('stand-in-connection-tags-input'), { value: 'project-qa' })
  await control.command('press', id('stand-in-connection-tags-input'), { key: 'Enter' })
  await control.command('waitFor', id('stand-in-connection-tags-tag-project-qa'))
  await captureScreenshot(control, 'connection-projects-specific-project.png', panel)
  await control.command('fill', id('stand-in-search-project-scope'), { value: secondProject.name })
  const secondSelection = id(`stand-in-connect-project-${secondProject.id}`)
  await control.command('clickWhenEnabled', secondSelection)
  await control.command('waitFor', `${secondSelection}[aria-checked="true"]`)
  await choose(control, 'stand-in-project-tag-scope', `local:${secondProject.id}`)
  await control.command('waitFor', id('stand-in-project-tag-scope'), { text: secondProject.name })
  await control.command('waitFor', id('stand-in-connection-tags-tag-project-qa'), {
    visible: false,
  })
  await control.command('fill', id('stand-in-connection-tags-input'), {
    value: 'second-project-qa',
  })
  await control.command('press', id('stand-in-connection-tags-input'), { key: 'Enter' })
  await control.command('waitFor', id('stand-in-connection-tags-tag-second-project-qa'))
  await captureScreenshot(control, 'connection-projects-second-project-tags.png', panel)
  await saveScope(control, projectList)
  await control.command('clickWhenEnabled', id('stand-in-project-add-scope'))
  await control.command('clickWhenEnabled', id('stand-in-participating-issues'))
  await choose(control, 'stand-in-project-participatingTrigger', 'assignment')
  await choose(control, 'stand-in-project-participatingCommentMode', 'following')
  await saveScope(control, projectList)
  await captureScreenshot(control, 'connection-projects-custom-issue-triggers.png', panel)
  await control.command('clickWhenEnabled', id('stand-in-connections-back'))

  const accountChecks = async () =>
    (await fixture.operations()).filter(operation => operation === 'auth-status').length
  const beforeAccountCheck = await accountChecks()
  await control.command('waitFor', id('stand-in-add-dingtalk-connection'), {
    text: '打开后检查账号',
  })
  assert.equal(
    await accountChecks(),
    beforeAccountCheck,
    'Opening the connection directory must not check the DingTalk account'
  )
  await enterSource(control, 'dingtalk')
  await control.command('waitFor', dingtalk('connections'))
  assert.ok(
    (await accountChecks()) > beforeAccountCheck,
    'Opening DingTalk must check the actual account'
  )
  const beforeGroup = (await load()).primary
  const savedPreviousScope = beforeGroup.connections.find(row => row.profile === previousProfile)
  assert.ok(savedPreviousScope, 'The previous account must have its own saved scope')
  assert.equal(beforeGroup.collaboration.independentTrigger, 'both')
  assert.equal(beforeGroup.collaboration.independentCommentMode, 'following')
  assert.equal(beforeGroup.collaboration.projectTrigger, 'mention')
  assert.equal(beforeGroup.collaboration.projectCommentMode, 'all')
  assert.equal(beforeGroup.collaboration.participatingCommentMode, 'following')
  await control.command('clickWhenEnabled', dingtalk('add-scope'))
  await captureScreenshot(control, 'connection-dingtalk-choose-scope.png', panel)
  await control.command('clickWhenEnabled', dingtalk('kind-group'))
  await control.command('clickWhenEnabled', dingtalk('choose-all'))
  await control.command('waitFor', id('stand-in-primary-save'), {
    text: '保存接收范围',
    enabled: true,
  })
  await control.command('waitFor', id('stand-in-primary-cancel'), { text: '放弃', enabled: true })
  await captureScreenshot(control, 'connection-dingtalk-all-groups-before-discard.png', panel)
  await control.command('clickWhenEnabled', id('stand-in-connections-back'))
  await control.command('waitFor', id('stand-in-scope-keep-editing'))
  await control.command('clickWhenEnabled', id('stand-in-scope-keep-editing'))
  await control.command('waitFor', id('stand-in-primary-save'), {
    text: '保存接收范围',
    enabled: true,
  })
  await control.command('clickWhenEnabled', id('stand-in-connections-back'))
  await control.command('clickWhenEnabled', id('stand-in-scope-discard'))
  await control.command('waitFor', dingtalk('add-scope'))
  await control.command('waitFor', dingtalk('open-scope-group-*'), { visible: false })
  assert.deepEqual((await load()).primary, beforeGroup, 'Back discards the new all-groups scope')
  await control.command('clickWhenEnabled', dingtalk('add-scope'))
  await control.command('clickWhenEnabled', dingtalk('kind-group'))
  await control.command('clickWhenEnabled', dingtalk('choose-all'))
  await control.command('clickWhenEnabled', id('stand-in-primary-cancel'))
  await control.command('waitFor', dingtalk('add-scope'))
  await control.command('waitFor', id('stand-in-scope-discard'), { visible: false })
  assert.deepEqual(
    (await load()).primary,
    beforeGroup,
    'Explicit Discard button leaves the scope directly without double-confirming'
  )
  await control.command('clickWhenEnabled', dingtalk('add-scope'))
  await control.command('clickWhenEnabled', dingtalk('kind-group'))
  await control.command('waitFor', dingtalk('query'), { visible: false })
  await control.command('clickWhenEnabled', dingtalk('choose-selected'))
  await control.command('fill', dingtalk('query'), { value: 'Scoped Group' })
  await control.command('clickWhenEnabled', dingtalk('search'))
  await control.command('clickWhenEnabled', dingtalk('result-scoped-group'))
  await choose(control, 'stand-in-dingtalk-message-scope-scoped-group', 'mentions')
  await captureScreenshot(control, 'connection-dingtalk-custom-group-trigger.png', panel)
  assert.deepEqual((await load()).primary, beforeGroup, 'Choosing a group keeps it uncommitted')
  await saveScope(control, dingtalk('add-scope'))
  const savedGroup = dingtalk('open-scope-group-scoped-group')
  await control.command('waitFor', savedGroup)
  assert.deepEqual(
    selectedSources((await load()).primary).find(row => row.id === 'scoped-group')?.policy,
    {
      automatic: true,
      immediate: true,
      askBeforeAct: true,
    }
  )
  await control.command('clickWhenEnabled', dingtalk('add-scope'))
  await control.command('clickWhenEnabled', dingtalk('kind-direct'))
  await control.command('clickWhenEnabled', dingtalk('choose-all'))
  await saveScope(control, dingtalk('add-scope'))
  await control.command('waitFor', dingtalk('open-scope-direct-*'))
  assert.equal(
    selectedSources((await load()).primary).find(row => row.kind === 'direct')?.policy.immediate,
    true
  )
  await captureScreenshot(control, 'connection-dingtalk-group-and-all-private.png', panel)
  const privateScope = dingtalk('open-scope-direct-*')
  const confirmPrivate = dingtalk('policy-all-direct-confirm-replies')
  await control.command('clickWhenEnabled', privateScope)
  await control.command('waitFor', dingtalk('policy-all-direct-session-strategy'), {
    visible: true,
  })
  await control.command('waitFor', `${confirmPrivate}[aria-checked="true"]`, { visible: true })
  await control.command('clickWhenEnabled', confirmPrivate)
  await control.command('clickWhenEnabled', dingtalk('policy-all-direct-keep-confirmation'))
  await control.command('waitFor', `${confirmPrivate}[aria-checked="true"]`)
  await control.command('clickWhenEnabled', confirmPrivate)
  await control.command('clickWhenEnabled', dingtalk('policy-all-direct-allow-replies'))
  await control.command('waitFor', `${confirmPrivate}[aria-checked="false"]`)
  await saveScope(control, privateScope)
  const afterGrant = (await load()).primary
  assert.deepEqual(
    afterGrant.connections.find(row => row.profile === previousProfile),
    savedPreviousScope,
    'Changing reply approval on the current account must preserve the previous account scope'
  )
  const granted = selectedSources(afterGrant)
  assert.equal(granted.find(row => row.kind === 'direct')?.policy.askBeforeAct, false)
  assert.equal(granted.find(row => row.kind === 'group')?.policy.askBeforeAct, true)
  await control.command('clickWhenEnabled', privateScope)
  await control.command('waitFor', `${confirmPrivate}[aria-checked="false"]`)
  await control.command('clickWhenEnabled', confirmPrivate)
  await saveScope(control, privateScope)
  assert.equal(
    selectedSources((await load()).primary).find(row => row.kind === 'direct')?.policy.askBeforeAct,
    true
  )
  const beforeRemoval = (await load()).primary
  await control.command('clickWhenEnabled', dingtalk('open-scope-group-scoped-group-remove'))
  await control.command('waitFor', dingtalk('open-scope-group-scoped-group-pending-removal'), {
    text: '待移除',
  })
  assert.deepEqual((await load()).primary, beforeRemoval, 'Remove waits for explicit Save')
  await control.command('clickWhenEnabled', dingtalk('open-scope-group-scoped-group-undo-remove'))
  await control.command('waitFor', savedGroup)
  await control.command('clickWhenEnabled', dingtalk('open-scope-group-scoped-group-remove'))
  await save(control)
  const privateOnly = (await load()).primary
  assert.equal(privateOnly.dingTalkConnectionMode, 'confirmed')
  assert.equal(privateOnly.delegation, undefined)
  assert.equal(privateOnly.collaboration.participatingTrigger, 'assignment')
  assert.equal(privateOnly.collaboration.includeIndependentIssues, true)
  assert.equal(privateOnly.collaboration.allProjects, false)
  assert.deepEqual(privateOnly.collaboration.tagFilters, { independent: ['independent-qa'] })
  assert.deepEqual(privateOnly.collaboration.projectTagFilters, [
    { id: project.id, store: 'local', tags: ['project-qa'] },
    { id: secondProject.id, store: 'local', tags: ['second-project-qa'] },
  ])
  assert.deepEqual(privateOnly.collaboration.projects, [
    { id: project.id, store: 'local' },
    { id: secondProject.id, store: 'local' },
  ])
  assert.deepEqual(
    selectedSources(privateOnly).map(row => [row.kind, row.id, row.scope]),
    [['direct', '*', 'all']]
  )

  await openConnections(control)
  await enterSource(control, 'projects')
  await control.command('clickWhenEnabled', id('stand-in-project-open-scope-projects'))
  await control.command('waitFor', id('stand-in-project-projectCommentMode'), {
    text: '范围内全部事项',
  })
  await control.command('waitFor', id('stand-in-project-projectTrigger'), { text: '仅评论 @ 我' })
  await control.command('waitFor', id('stand-in-connection-tags-tag-project-qa'))
  await choose(control, 'stand-in-project-tag-scope', `local:${secondProject.id}`)
  await control.command('waitFor', id('stand-in-connection-tags-tag-second-project-qa'))
  await control.command('waitFor', id('stand-in-connection-tags-tag-project-qa'), {
    visible: false,
  })
  await captureScreenshot(control, 'connection-projects-saved-tag-filter.png', panel)
  await control.command('clickWhenEnabled', id('stand-in-connections-back'))
  await control.command('clickWhenEnabled', id('stand-in-connections-back'))
  await enterSource(control, 'dingtalk')
  await control.command('waitFor', dingtalk('open-scope-direct-*'))
  await captureScreenshot(control, 'connection-dingtalk-all-private-messages.png', panel)
  await control.command('clickWhenEnabled', dingtalk('add-scope'))
  await control.command('clickWhenEnabled', dingtalk('scope-all'))
  await control.command('waitFor', id('stand-in-path-scope'), { text: '全部消息' })
  await captureScreenshot(control, 'connection-dingtalk-all-messages.png', panel)
  await save(control)
  const all = selectedSources((await load()).primary)
  assert.deepEqual(
    all
      .map(row => [row.kind, row.id, row.scope, row.policy.immediate, row.policy.askBeforeAct])
      .sort(),
    [
      ['direct', '*', 'all', true, true],
      ['group', '*', 'all', true, true],
    ]
  )
  assert.equal(all.find(row => row.kind === 'group').collectionKey, 'all-messages')
  assert.equal(new Set(all.map(row => row.profile)).size, 1)

  await openConnections(control)
  await enterSource(control, 'dingtalk')
  await control.command('waitFor', dingtalk('open-all-scope'))
  await captureScreenshot(control, 'connection-dingtalk-saved-all-messages.png', panel)
  await control.command('clickWhenEnabled', dingtalk('open-all-scope-remove'))
  await control.command('waitFor', dingtalk('open-all-scope-pending-removal'), { text: '待移除' })
  assert.deepEqual(selectedSources((await load()).primary), all, 'Remove only changes the draft')
  await captureScreenshot(control, 'connection-dingtalk-all-messages-removed-draft.png', panel)
  await save(control)
  const afterRemove = (await load()).primary
  assert.deepEqual(selectedSources(afterRemove), [])
  assert.deepEqual(afterRemove.collaboration, privateOnly.collaboration)
  await openConnections(control)
  await enterSource(control, 'dingtalk')
  await control.command('waitFor', dingtalk('open-all-scope'), { visible: false })
  await control.command('clickWhenEnabled', dingtalk('add-scope'))
  await control.command('clickWhenEnabled', dingtalk('scope-all'))
  await save(control)
  assert.ok(!(await fixture.operations()).includes('send'))
  await verifyScheduleEditor(control, userId, options)
}
