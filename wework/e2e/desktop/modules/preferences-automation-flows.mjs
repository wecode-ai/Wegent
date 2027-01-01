import { waitForSnapshot } from './conversation-layout.mjs'

import { telemetryEvents } from './response-protocol.mjs'

import {
  DEFAULT_STEP_TIMEOUT_MS,
  TELEMETRY_FORBIDDEN_PROPERTY_PATTERN,
  TELEMETRY_SAFE_PROPERTY_KEYS,
  TELEMETRY_TEST_PROJECT_KEY,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
} from './shared.mjs'

import { captureVerificationScreenshot, waitForAttribute } from './workspace-flows.mjs'

// Background events can share the first batch. Scope their extra fields to the
// event and validate their values independently of the production serializer.
const startupEvents = new Map([
  ['app_started', {}],
  ['app_startup_attempted', {}],
  ['app_startup_failed', {}],
  ['app_startup_succeeded', {}],
  ['feature_opened', {}],
  ['telemetry_preference_changed', {}],
  ['plugin_auto_update_succeeded', { domain: ['plugin'] }],
  ['collaboration_funnel', { source: ['unknown'], step: ['entry_visible', 'assignment_visible'] }],
])

async function verifyInitialTelemetryConsent(control, sensitiveValues) {
  const overlaySelector = '[data-testid="telemetry-consent-overlay"]'
  await control.command('waitFor', overlaySelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await new Promise(resolvePromise => setTimeout(resolvePromise, 750))
  assert.equal(
    control.telemetryRequestCount(),
    0,
    'Telemetry was sent before the user made an explicit consent choice'
  )

  await control.command('click', '[data-testid="telemetry-consent-accept"]')
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('telemetry-consent-overlay'),
    'The first-run telemetry consent prompt did not close after accepting'
  )

  await control.awaitTelemetryEvent('app_started')
  const requests = control.telemetryRequests
  const events = requests.flatMap(request => telemetryEvents(request.payload))
  assert.ok(events.length > 0, 'The telemetry request did not contain an event')
  const appStarted = events.find(event => event.event === 'app_started')
  assert.ok(appStarted, 'The first telemetry request did not include app_started')
  assert.equal(appStarted.properties?.surface, 'main')

  for (const event of events) {
    const fields = startupEvents.get(event.event)
    assert.ok(fields, `The initial telemetry request contained an unexpected event: ${event.event}`)
    assert.ok(event.properties && typeof event.properties === 'object')
    for (const [key, values] of Object.entries(fields)) {
      assert.ok(
        values.includes(event.properties[key]),
        `Unexpected ${event.event} property: ${key}`
      )
    }
    assert.ok(['mac', 'win', 'linux'].includes(event.properties.platform))
    assert.equal(event.properties.platform, event.properties.os)
    assert.equal(event.properties.event_schema_version, 1)
    assert.equal(event.properties.telemetry_source, 'wework')
    for (const propertyName of Object.keys(event.properties)) {
      assert.equal(
        TELEMETRY_SAFE_PROPERTY_KEYS.has(propertyName) || Object.hasOwn(fields, propertyName),
        true,
        `Telemetry sent a property outside the privacy allowlist: ${propertyName}`
      )
      if (propertyName === 'token') {
        assert.equal(
          event.properties[propertyName],
          TELEMETRY_TEST_PROJECT_KEY,
          'Telemetry sent an unexpected PostHog project key'
        )
      } else if (propertyName === '$process_person_profile') {
        assert.equal(
          event.properties[propertyName],
          false,
          'Telemetry attempted to create or update a PostHog person profile'
        )
      } else {
        assert.equal(
          TELEMETRY_FORBIDDEN_PROPERTY_PATTERN.test(propertyName),
          false,
          `Telemetry sent a potentially sensitive property: ${propertyName}`
        )
      }
    }
    assert.equal(event.$set, undefined, 'Telemetry sent person profile properties')
    assert.equal(event.$set_once, undefined, 'Telemetry sent persistent person properties')
  }

  for (const sensitiveValue of sensitiveValues.filter(Boolean)) {
    assert.equal(
      requests.some(request => request.rawBody.includes(String(sensitiveValue))),
      false,
      `Telemetry leaked a sensitive runtime value: ${String(sensitiveValue).slice(0, 24)}`
    )
  }
}

async function declineInitialTelemetryConsent(control) {
  const overlaySelector = '[data-testid="telemetry-consent-overlay"]'
  await control.command('waitFor', overlaySelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    visible: true,
  })
  await control.command('clickWhenEnabled', '[data-testid="telemetry-consent-decline"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('telemetry-consent-overlay'),
    'The first-run telemetry consent prompt did not close after declining'
  )
}

export async function openSettingsFromAccountMenu(control) {
  // The account menu loads its contents lazily on the first open.
  const ready = { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  await control.command('clickWhenEnabled', '[data-testid="settings-button"]', ready)
  await control.command('clickWhenEnabled', '[data-testid="settings-menu-button"]', ready)
}

async function setExperimentalFeaturesEnabled(control, enabled) {
  const settingsButtonCount = Number(
    await control.command('getElementCount', '[data-testid="settings-button"]', {
      visible: true,
    })
  )
  if (settingsButtonCount === 0) {
    await control.command('setAppPreferences', 'body', {
      value: JSON.stringify({ experimentalFeaturesEnabled: enabled }),
    })
    return
  }

  const toggleSelector = '[data-testid="general-experimental-features-toggle"]'
  await openSettingsFromAccountMenu(control)
  // The first settings visit loads the Core DSH settings module and its dependencies.
  await control.command('waitFor', '[data-testid="general-settings-page"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.includes('general-experimental-features-toggle'),
    'The experimental features control did not mount'
  )
  // Suspense retains hidden settings DOM while its next module is loading.
  await control.command('waitFor', '[data-testid="dsh-settings-loading"]', {
    visible: false,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('scrollIntoView', toggleSelector, { visible: true })
  await control.command('waitFor', toggleSelector, { visible: true })
  if (
    (await control.command('getAttribute', toggleSelector, { value: 'aria-checked' })) !==
    String(enabled)
  ) {
    await control.command('click', toggleSelector)
    await waitForAttribute(
      control,
      toggleSelector,
      'aria-checked',
      String(enabled),
      `${enabled ? 'Enabling' : 'Disabling'} experimental features was not persisted`
    )
  }
  await control.command('click', '[data-testid="settings-back-button"]')
}

async function ensureExperimentalFeaturesEnabled(control) {
  await setExperimentalFeaturesEnabled(control, true)
}

async function setRuntimeTokenMetricsEnabled(control, enabled) {
  await control.command('navigate', 'body', { value: '/settings/general' })
  await control.command('waitFor', '[data-testid="general-settings-page"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const toggleSelector = '[data-testid="general-runtime-token-metrics-toggle"]'
  await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.includes('general-runtime-token-metrics-toggle'),
    'The runtime token metrics control did not mount'
  )
  await control.command('waitFor', '[data-testid="dsh-settings-loading"]', {
    visible: false,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  // The switch can mount before the saved preference loads and then render the
  // default, disabled state. Wait for an enabled, settled switch before reading
  // or clicking it; the click command does not depend on the row being visible.
  await control.command('waitFor', toggleSelector, {
    enabled: true,
    stableMs: 300,
  })
  await control.command('scrollIntoView', toggleSelector)
  if (
    (await control.command('getAttribute', toggleSelector, { value: 'aria-checked' })) !==
    String(enabled)
  ) {
    await control.command('click', toggleSelector)
    await waitForAttribute(
      control,
      toggleSelector,
      'aria-checked',
      String(enabled),
      `${enabled ? 'Enabling' : 'Disabling'} runtime token metrics was not persisted`
    )
  }
  assert.equal(
    JSON.parse(await control.command('getAppPreferences', 'body')).runtimeTokenMetricsEnabled,
    enabled,
    'The runtime token metrics preference did not reach desktop preferences'
  )
  await control.command('navigate', 'body', { value: '/' })
}

async function ensureRuntimeTokenMetricsEnabled(control) {
  await setRuntimeTokenMetricsEnabled(control, true)
}

async function ensureExperimentalFeaturesDisabled(control) {
  await setExperimentalFeaturesEnabled(control, false)
}

async function navigateToApplications(control, tab = 'web') {
  await control.command('navigate', 'body', { value: '/sites' })
  const tabSelector =
    tab === 'miniapp'
      ? '[data-testid="applications-tab-miniapp"]'
      : '[data-testid="applications-tab-web"]'
  await control.command('waitFor', tabSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('click', tabSelector)
  await control.command('waitFor', '[data-testid="sites-create-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
}

function sitesMarketplacePlugin(installed) {
  return {
    id: 501,
    remotePluginId: 'wegent~Plugin_501',
    name: 'wegent-sites',
    displayName: '快速建站',
    description: 'Build and deploy websites with Wegent Sites',
    version: '0.1.0',
    author: 'Wegent Team',
    visibility: 'public',
    featured: true,
    installed,
    enabled: installed,
    installedPluginId: installed ? 601 : null,
    sourceType: 'marketplace',
    interface: {
      displayName: '快速建站',
      shortDescription: 'Build and deploy sites with Wegent',
      category: 'Productivity',
      defaultPrompt: ['Build an internal website and validate it locally'],
    },
    components: {
      skills: [
        {
          name: 'sites:sites-building',
          description: 'Build and validate sites',
          path: 'skills/sites-building/SKILL.md',
        },
      ],
      commands: [],
      agents: [],
      hooks: [],
      mcps: [],
      lsps: [],
      monitors: [],
      bins: [],
    },
    manifest: { name: 'wegent-sites' },
    ownerUserId: 0,
  }
}

function installedSitesPlugin(deviceId = 'local-device') {
  const marketplacePlugin = sitesMarketplacePlugin(true)
  return {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'InstalledPlugin',
    metadata: {
      name: 'wegent-sites',
      namespace: 'default',
      labels: { id: '601' },
    },
    spec: {
      source: {
        type: 'marketplace',
        providerKey: 'wegent-marketplace',
        pluginKey: 'wegent-sites',
        catalogItemId: '501',
        marketplace: 'wegent',
      },
      displayName: '快速建站',
      description: marketplacePlugin.description,
      version: marketplacePlugin.version,
      author: marketplacePlugin.author,
      installState: 'installed',
      enabled: true,
      componentStates: {},
      manifest: marketplacePlugin.manifest,
      components: marketplacePlugin.components,
      interface: marketplacePlugin.interface,
      packageRef: {
        storageKey: 'skill-binaries/601',
        checksum: 'sha256:desktop-e2e-sites',
        sizeBytes: 1024,
      },
      sourcePayload: { filename: 'wegent-sites.zip' },
    },
    status: {
      state: 'Available',
      devices: [{ deviceId, state: 'installed' }],
    },
  }
}

function miniProgramMarketplacePlugin(installed) {
  return {
    id: 502,
    remotePluginId: 'wegent~Plugin_502',
    name: 'weibo-miniapp-h5-develop-agent',
    displayName: '微博小程序H5开发助手',
    description: 'Build and publish mini programs',
    version: '0.1.0',
    author: 'Wegent Team',
    visibility: 'public',
    featured: true,
    installed,
    enabled: installed,
    installedPluginId: installed ? 602 : null,
    sourceType: 'marketplace',
    interface: {
      displayName: '微博小程序H5开发助手',
      shortDescription: 'Build and publish mini programs with Wegent',
      category: 'Productivity',
      defaultPrompt: ['创建并发布一个小程序'],
    },
    components: {
      skills: [
        {
          name: 'mini-program:building',
          description: 'Build and publish mini programs',
          path: 'skills/building/SKILL.md',
        },
      ],
      commands: [],
      agents: [],
      hooks: [],
      mcps: [],
      lsps: [],
      monitors: [],
      bins: [],
    },
    manifest: { name: 'weibo-miniapp-h5-develop-agent' },
    ownerUserId: 0,
  }
}

function installedMiniProgramPlugin(deviceId = 'local-device') {
  const marketplacePlugin = miniProgramMarketplacePlugin(true)
  return {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'InstalledPlugin',
    metadata: {
      name: 'weibo-miniapp-h5-develop-agent',
      namespace: 'default',
      labels: { id: '602' },
    },
    spec: {
      source: {
        type: 'marketplace',
        providerKey: 'wegent-marketplace',
        pluginKey: 'weibo-miniapp-h5-develop-agent',
        catalogItemId: '502',
        marketplace: 'wegent',
      },
      displayName: '微博小程序H5开发助手',
      description: marketplacePlugin.description,
      version: marketplacePlugin.version,
      author: marketplacePlugin.author,
      installState: 'installed',
      enabled: true,
      componentStates: {},
      manifest: marketplacePlugin.manifest,
      components: marketplacePlugin.components,
      interface: marketplacePlugin.interface,
      packageRef: {
        storageKey: 'skill-binaries/602',
        checksum: 'sha256:desktop-e2e-mini-program',
        sizeBytes: 1024,
      },
      sourcePayload: { filename: 'weibo-miniapp-h5-develop-agent.zip' },
    },
    status: {
      state: 'Available',
      devices: [{ deviceId, state: 'installed' }],
    },
  }
}

export {
  verifyInitialTelemetryConsent,
  declineInitialTelemetryConsent,
  ensureRuntimeTokenMetricsEnabled,
  setRuntimeTokenMetricsEnabled,
  ensureExperimentalFeaturesDisabled,
  ensureExperimentalFeaturesEnabled,
  verifySitesAccessConfiguration,
  sitesMarketplacePlugin,
  installedSitesPlugin,
  miniProgramMarketplacePlugin,
  installedMiniProgramPlugin,
}

async function openSiteAccessDialog(control) {
  await control.command('clickWhenEnabled', '[data-testid="site-more-prj_e2e_product"]')
  await control.command('clickWhenEnabled', '[data-testid="site-access-menu-item-prj_e2e_product"]')
  await control.command('waitFor', '[data-testid="site-access-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function verifySitesAccessConfiguration(control) {
  await navigateToApplications(control)
  await control.command('waitFor', '[data-testid="site-row-prj_e2e_product"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await openSiteAccessDialog(control)
  await control.command('clickWhenEnabled', '[data-testid="site-access-audience-custom"]')
  await control.command('waitFor', '[data-testid="site-access-empty"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('clickIfPresent', '[data-testid="site-access-save"]:not([disabled])'),
    'missing',
    'An empty restricted scope must require a selection or a scope change'
  )
  for (const username of ['e2e-viewer-b', 'e2e-viewer-a']) {
    await control.command('waitFor', '[data-testid="site-access-search"]', {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('fill', '[data-testid="site-access-search"]', { value: username })
    await control.command(
      'clickWhenEnabled',
      `[data-testid="site-access-member-select-${username}"]`
    )
  }
  await control.command('clickWhenEnabled', '[data-testid="site-access-save"]')
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('site-access-dialog') &&
      /访问权限已保存|Access permissions saved/.test(snapshot.text),
    'Saving Site access did not update the access dialog',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.deepEqual(
    control.siteAccessPolicy.subjects,
    ['e2e-viewer-a', 'e2e-viewer-b'],
    'Saving Site access did not persist through the Backend fixture'
  )
  assert.deepEqual(
    control.siteAccessUpdateRequests.at(-1),
    {
      audience: 'custom',
      subjects: ['e2e-viewer-a', 'e2e-viewer-b'],
      department_targets: [],
      expected_revision_number: 2,
    },
    'Saving Site access did not send the loaded policy revision'
  )
  await captureVerificationScreenshot(control, 'plugins-06-site-access.png')
  await control.command('click', '[data-testid="site-access-close"]')
  await control.command('waitFor', '[data-testid="site-access-dialog"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await openSiteAccessDialog(control)
  for (const username of ['e2e-viewer-a', 'e2e-viewer-b']) {
    await control.command('waitFor', `[data-testid="site-access-member-remove-${username}"]`, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }

  await control.command('fill', '[data-testid="site-access-search"]', { value: 'team' })
  for (const departmentId of [7001, 7002]) {
    await control.command(
      'waitFor',
      `[data-testid="site-access-search-department-${departmentId}"]`,
      { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
  }
  const departmentResults = await control.command(
    'getText',
    '[data-testid="site-access-search-results"]'
  )
  for (const expected of ['engineering/team', '#7001', 'design/team', '#7002']) {
    assert.ok(
      departmentResults.includes(expected),
      `Same-name Site departments must show their path and ID: ${expected}`
    )
  }
  assert.deepEqual(
    control.siteAccessGroupSearchRequests.at(-1),
    { query: 'team', includeOrganization: true, includeMemberCounts: false },
    'Site department search must request organization results without member counts'
  )
  await control.command('clickWhenEnabled', '[data-testid="site-access-search-department-7001"]')
  await control.command('waitFor', '[data-testid="site-access-department-remove-7001"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const selectedTargets = await control.command(
    'getText',
    '[data-testid="site-access-selected-targets"]'
  )
  assert.ok(
    selectedTargets.includes('Team · #7001'),
    'The selected Site department tag must keep its namespace ID'
  )

  await control.command(
    'clickWhenEnabled',
    '[data-testid="site-access-member-remove-e2e-viewer-b"]'
  )
  await control.command('waitFor', '[data-testid="site-access-member-remove-e2e-viewer-b"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  control.setSiteDirectoryUnavailable(true)
  await control.command('fill', '[data-testid="site-access-search"]', { value: 'e2e' })
  await control.command('waitFor', '[data-testid="site-access-member-select-e2e-viewer-b"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="site-access-search-retry"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const failedDepartmentSearch = await control.command(
    'getText',
    '[data-testid="site-access-search-results"]'
  )
  assert.ok(
    /Department search failed|部门搜索失败/.test(failedDepartmentSearch),
    'A failed Site department lookup must leave member results available and offer retry'
  )
  const userSearchCountBeforeRetry = control.siteAccessUserSearchRequests.length
  const groupSearchCountBeforeRetry = control.siteAccessGroupSearchRequests.length
  control.setSiteDirectoryUnavailable(false)
  await control.command('clickWhenEnabled', '[data-testid="site-access-search-retry"]')
  await control.command('waitFor', '[data-testid="site-access-search-department-7003"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    control.siteAccessUserSearchRequests.length,
    userSearchCountBeforeRetry,
    'Retrying a failed Site department search must not repeat the member search'
  )
  assert.ok(
    control.siteAccessGroupSearchRequests.length > groupSearchCountBeforeRetry,
    'Retrying a failed Site department search must repeat the department search'
  )
  assert.deepEqual(
    control.siteAccessGroupSearchRequests.at(-1),
    { query: 'e2e', includeOrganization: true, includeMemberCounts: false },
    'Retrying Site department search must keep the Sites directory query contract'
  )
  await control.command(
    'clickWhenEnabled',
    '[data-testid="site-access-member-select-e2e-viewer-b"]'
  )
  await control.command('waitFor', '[data-testid="site-access-member-remove-e2e-viewer-b"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  const revisionBeforeDepartmentSave = control.siteAccessPolicy.revision_number
  control.setSiteDirectoryUnavailable(true)
  await control.command('clickWhenEnabled', '[data-testid="site-access-save"]')
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('site-access-dialog') &&
      /department directory is unavailable|暂时无法连接部门目录/i.test(snapshot.text),
    'A Site department save must fail closed when the directory is unavailable',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.equal(
    control.siteAccessPolicy.revision_number,
    revisionBeforeDepartmentSave,
    'A failed Site department save must not change the stored policy'
  )
  control.setSiteDirectoryUnavailable(false)
  await control.command('clickWhenEnabled', '[data-testid="site-access-save"]')
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('site-access-dialog') &&
      /访问权限已保存|Access permissions saved/.test(snapshot.text),
    'Saving Site access with a department did not update the access dialog',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.deepEqual(
    control.siteAccessPolicy.subjects,
    ['e2e-viewer-a', 'e2e-viewer-b'],
    'Saving a mixed Site access policy dropped the selected members'
  )
  assert.deepEqual(
    control.siteAccessPolicy.department_targets,
    [{ entity_type: 'namespace', entity_id: '7001', display_name: 'Team' }],
    'Saving Site access did not persist the selected department'
  )
  assert.equal(
    control.siteAccessPolicy.department_targets[0].display_name,
    'Team',
    'Saving Site access did not persist the department display name'
  )
  assert.equal(
    control.siteAccessPolicy.revision_number,
    revisionBeforeDepartmentSave + 1,
    'Saving a Site department grant did not advance the policy revision'
  )
  assert.deepEqual(
    control.siteAccessUpdateRequests.at(-1),
    {
      audience: 'custom',
      subjects: ['e2e-viewer-a', 'e2e-viewer-b'],
      department_targets: [{ entity_type: 'namespace', entity_id: '7001', display_name: 'Team' }],
      expected_revision_number: revisionBeforeDepartmentSave,
    },
    'Saving Site access did not use the expected policy revision'
  )
  await control.command('click', '[data-testid="site-access-close"]')
  await control.command('waitFor', '[data-testid="site-access-dialog"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await openSiteAccessDialog(control)
  for (const selector of [
    '[data-testid="site-access-member-remove-e2e-viewer-a"]',
    '[data-testid="site-access-member-remove-e2e-viewer-b"]',
    '[data-testid="site-access-department-remove-7001"]',
  ]) {
    await control.command('waitFor', selector, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  assert.ok(
    (await control.command('getText', '[data-testid="site-access-selected-targets"]')).includes(
      'Team · #7001'
    ),
    'Reopening Site access must restore the department namespace ID'
  )

  control.siteAccessPolicy = {
    ...control.siteAccessPolicy,
    subjects: ['e2e-viewer-a'],
    revision_number: control.siteAccessPolicy.revision_number + 1,
  }
  const conflictingRevision = control.siteAccessPolicy.revision_number
  await control.command('clickWhenEnabled', '[data-testid="site-access-save"]')
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('site-access-dialog') &&
      /saved access policy has changed|访问权限已被更新/i.test(snapshot.text),
    'A stale Site access revision must surface a conflict',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.equal(
    await control.command('clickIfPresent', '[data-testid="site-access-save"]:not([disabled])'),
    'missing',
    'A conflicted Site access save must stay disabled until the policy is reloaded'
  )
  assert.equal(
    control.siteAccessPolicy.revision_number,
    conflictingRevision,
    'A conflicted Site access save must not overwrite the newer policy'
  )
  assert.deepEqual(
    control.siteAccessPolicy.subjects,
    ['e2e-viewer-a'],
    'A conflicted Site access save must leave the newer policy intact'
  )
  await control.command('waitFor', '[data-testid="site-access-retry"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="site-access-retry"]')
  await control.command('waitFor', '[data-testid="site-access-member-remove-e2e-viewer-b"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="site-access-department-remove-7001"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="site-access-retry"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="site-access-close"]')
  await control.command('waitFor', '[data-testid="site-access-dialog"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await control.command('clickWhenEnabled', '[data-testid="site-more-prj_e2e_product"]')
  await control.command(
    'clickWhenEnabled',
    '[data-testid="site-collaborators-menu-item-prj_e2e_product"]'
  )
  await control.command('waitFor', '[data-testid="site-collaborators-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', '[data-testid="site-collaborator-subject-input"]', {
    value: 'not-a-real-collaborator',
  })
  await control.command('waitFor', '[data-testid="site-collaborator-search-empty"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('clickIfPresent', '[data-testid="site-collaborator-add"]'),
    'missing',
    'An arbitrary username could be submitted without selecting a search result'
  )
  await control.command('fill', '[data-testid="site-collaborator-subject-input"]', {
    value: 'e2e-collaborator',
  })
  await control.command(
    'clickWhenEnabled',
    '[data-testid="site-collaborator-option-e2e-collaborator"]'
  )
  await control.command('clickWhenEnabled', '[data-testid="site-collaborator-add"]')
  await control.command('waitFor', '[data-testid="site-collaborator-remove-e2e-collaborator"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.deepEqual(
    control.siteCollaborators.map(item => item.subject),
    ['e2e-collaborator'],
    'Adding a Site collaborator did not persist through the Backend fixture'
  )
  await control.command(
    'clickWhenEnabled',
    '[data-testid="site-collaborator-remove-e2e-collaborator"]'
  )
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('site-collaborators-dialog') &&
      !snapshot.testIds.includes('site-collaborator-remove-e2e-collaborator'),
    'Removing a Site collaborator did not update the collaborator dialog',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.deepEqual(
    control.siteCollaborators,
    [],
    'Removing a Site collaborator did not persist through the Backend fixture'
  )
  await captureVerificationScreenshot(control, 'plugins-07-site-collaborators.png')
  await control.command('click', '[data-testid="site-collaborators-close"]')
}
