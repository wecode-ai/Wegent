import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const packages = [
  'browser-runtime',
  'conversation-export',
  'ui-core-apps',
  'ui-core-settings',
  'ui-plugin-center',
  'ui-applications',
  'ui-automations',
  'ui-reply-predictions',
  'ui-cloud-work',
  'ui-home-focus',
  'ui-home-developer',
  'ui-process-explorer',
  'ui-git',
  'ui-outputs',
  'ui-feedback',
]

async function loadPlugin(packageName) {
  const source = await readFile(new URL(`./${packageName}/client.js`, import.meta.url), 'utf8')
  let handoff
  const window = {
    __ModuleLoader__: {
      load(value) {
        handoff = value
      },
    },
  }
  vm.runInNewContext(source, { window })
  assert.ok(handoff)
  return { plugin: handoff.factory(() => {}), window }
}

async function registrationsOf(packageName) {
  const { plugin } = await loadPlugin(packageName)
  const registrations = []
  const injections = []
  const ctx = {
    slots: {
      inject(slot, factory) {
        injections.push(slot)
        const result = factory()
        if (result?.next) {
          for (const disposer of result) assert.equal(typeof disposer, 'function')
        }
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
    wework: {
      contributions: {
        register(_owner, slotName, descriptor) {
          registrations.push({
            descriptor,
            options: { name: slotName, id: descriptor.id },
          })
          return () => {}
        },
      },
    },
  }
  plugin.apply(ctx)
  return { injections, plugin, registrations }
}

test('all Wework UI packages are standard DSH client plugins', async () => {
  for (const packageName of packages) {
    const { plugin } = await loadPlugin(packageName)
    assert.deepEqual(Array.from(plugin.inject), ['slots', 'wework'])
    assert.equal(typeof plugin.apply, 'function')
  }
})

test('core apps are contributed through wework.app', async () => {
  const { injections, registrations } = await registrationsOf('ui-core-apps')
  assert.deepEqual(injections, ['wework.app', 'wework.statusbar.tools', 'wework.statusbar.item'])
  const status = registrations.filter(entry => entry.options.name.startsWith('wework.statusbar.'))
  assert.deepEqual(
    status.map(({ options, descriptor }) => [options.name, options.id, descriptor.order]),
    [
      ['wework.statusbar.tools', 'core.account', 10],
      ['wework.statusbar.item', 'core.connection', 10],
      ['wework.statusbar.item', 'core.quota', 20],
      ['wework.statusbar.item', 'core.away', 30],
      ['wework.statusbar.item', 'core.notifications', 40],
      ['wework.statusbar.item', 'core.actions', 50],
    ]
  )
  assert.deepEqual(
    registrations
      .filter(entry => entry.options.name === 'wework.app')
      .map(entry => entry.options.id),
    ['wework', 'todo', 'wegent']
  )
  assert.equal(registrations[0].descriptor.module, 'plugins/wework-ui-core-apps.js')
  assert.equal(registrations[1].descriptor.module, 'plugins/wework-ui-core-apps.js')
  assert.equal(registrations[2].descriptor.urlSource, 'cloud-web')
})

test('core settings are metadata-driven DSH pages', async () => {
  const { injections, registrations } = await registrationsOf('ui-core-settings')
  assert.deepEqual(injections, ['wework.settings.page'])
  assert.equal(registrations.length, 16)
  for (const [owner, id] of [
    ['browser-runtime', 'browser'],
    ['ui-plugin-center', 'plugins'],
    ['ui-cloud-work', 'connections'],
  ]) {
    const owned = (await registrationsOf(owner)).registrations.find(
      entry => entry.options.name === 'wework.settings.page' && entry.options.id === id
    )
    assert.equal(owned?.descriptor.module, `plugins/wework-ui-${id}-settings.js`)
    assert.ok(!registrations.some(entry => entry.options.id === id))
  }
  assert.equal(registrations[0].descriptor.path, '/settings')
  assert.equal(registrations[0].descriptor.module, 'plugins/wework-ui-core-settings.js')
  assert.equal(registrations.at(-1).descriptor.module, 'plugins/wework-ui-core-settings.js')
  assert.equal('path' in registrations[0].options, false)
  assert.equal('module' in registrations[0].options, false)
  const openersRegistration = registrations.find(
    entry => entry.descriptor.path === '/settings/coding/openers'
  )
  assert.ok(openersRegistration, 'open-with settings must be registered as a core settings page')
  assert.equal(openersRegistration.descriptor.labelKey, 'settings_nav_workspace_openers')
  assert.equal(openersRegistration.descriptor.category, 'coding')
  assert.equal(openersRegistration.descriptor.desktopOnly, true)
})

test('first-party routes include independent schedules in sidebar navigation', async () => {
  const registrations = []
  const injections = []
  for (const packageName of [
    'ui-plugin-center',
    'ui-applications',
    'ui-automations',
    'ui-cloud-work',
  ]) {
    const result = await registrationsOf(packageName)
    registrations.push(...result.registrations)
    injections.push(...result.injections)
  }
  const routes = registrations.filter(entry => entry.options.name === 'wework.route')
  const navigation = registrations.filter(
    entry => entry.options.name === 'wework.sidebar.navigation'
  )
  const actions = registrations.filter(entry => entry.options.name === 'wework.action')
  assert.deepEqual(
    routes.map(entry => entry.descriptor.path),
    ['/plugins', '/plugins/create', '/plugins/manage', '/sites', '/automations', '/cloud-work']
  )
  assert.deepEqual(
    navigation.map(entry => entry.descriptor.path),
    ['/plugins', '/sites', '/automations', '/cloud-work']
  )
  assert.equal(injections.filter(slot => slot === 'wework.sidebar.navigation').length, 4)
  const schedules = navigation.find(entry => entry.descriptor.id === 'automations.navigation')
  assert.equal(schedules.descriptor.testId, 'automation-button')
  assert.equal(schedules.descriptor.labelKey, 'workbench.automation')
  assert.equal(schedules.descriptor.path, '/automations')
  assert.equal(schedules.descriptor.activeItem, 'automation')
  assert.ok(actions.some(entry => entry.descriptor.id === 'plugin-center.open'))
  assert.ok(
    routes
      .filter(entry => entry.descriptor.path.startsWith('/plugins'))
      .every(entry => entry.descriptor.workspaceTabKind === 'task')
  )
  assert.ok(routes.every(entry => /^plugins\/wework-ui-[a-z-]+\.js$/.test(entry.descriptor.module)))
  assert.ok(routes.every(entry => typeof entry.descriptor.icon === 'string'))
  assert.ok(routes.every(entry => entry.descriptor.restorePolicy === 'session'))
  assert.ok(routes.every(entry => typeof entry.descriptor.title === 'string'))
  assert.ok(routes.every(entry => !('component' in entry.descriptor)))
  assert.ok(registrations.every(entry => !('path' in entry.options)))
})

test('Git contributes UI only through generic positional extension points', async () => {
  const { injections, registrations } = await registrationsOf('ui-git')
  assert.deepEqual(injections, [
    'wework.workspace.menu.section',
    'wework.project.create.section',
    'wework.project.work.section',
    'wework.runtime-profile.workspace-policy',
    'wework.task.status',
    'wework.conversation.summary',
    'wework.board.card.status',
    'wework.settings.page',
  ])
  assert.equal(registrations.length, 9)
  assert.deepEqual(
    registrations.slice(0, 7).map(entry => entry.options.name),
    [
      'wework.workspace.menu.section',
      'wework.project.create.section',
      'wework.project.work.section',
      'wework.runtime-profile.workspace-policy',
      'wework.task.status',
      'wework.conversation.summary',
      'wework.board.card.status',
    ]
  )
  assert.deepEqual(
    registrations.slice(4, 7).map(entry => entry.options.name),
    ['wework.task.status', 'wework.conversation.summary', 'wework.board.card.status']
  )
  assert.deepEqual(
    registrations.slice(7).map(entry => entry.options.id),
    ['git-hosting', 'worktrees']
  )
  assert.deepEqual(JSON.parse(JSON.stringify(registrations[5].descriptor.requiredHostServices)), [
    'wework.environment',
  ])
})

test('outputs contributes a summary section regardless of Git repository detection', async () => {
  const { injections, registrations } = await registrationsOf('ui-outputs')
  assert.deepEqual(injections, ['wework.conversation.summary'])
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.name, 'wework.conversation.summary')
  assert.equal(
    registrations[0].descriptor.module,
    'plugins/wework-ui-outputs-conversation-summary.js'
  )
  assert.deepEqual(JSON.parse(JSON.stringify(registrations[0].descriptor.requiredHostServices)), [
    'wework.conversation.outputs',
  ])
  assert.equal(registrations[0].descriptor.presentation, 'section')
  assert.equal(
    registrations[0].descriptor.when,
    undefined,
    'Outputs must remain eligible when Git repository detection is false, true, or unknown'
  )
})

test('workbench modes contribute mutually exclusive home implementations', async () => {
  const focus = await registrationsOf('ui-home-focus')
  const developer = await registrationsOf('ui-home-developer')

  assert.deepEqual(focus.injections, ['wework.home'])
  assert.deepEqual(developer.injections, ['wework.home'])
  assert.equal(focus.registrations[0].descriptor.id, 'focus-home')
  assert.equal(developer.registrations[0].descriptor.id, 'developer-home')
})
