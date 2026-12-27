import assert from 'node:assert/strict'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { until } from './plugin-regression-fixture.mjs'
import { ACTIVE_COMPOSER_SELECTOR, ACTIVE_WORKBENCH_SELECTOR, resultDir } from './shared.mjs'

const testId = value => `[data-testid=${JSON.stringify(value)}]`
const decode = value =>
  value?.encoding === 'gzip+base64+json'
    ? JSON.parse(gunzipSync(Buffer.from(value.payload, 'base64')).toString('utf8'))
    : value

const PEER_EXISTING_PROJECT = 'peer-existing-project'
const PEER_BLANK_PROJECT = 'peer-blank-project'
const PEER_NOTE_FILE = 'peer-note.txt'
const PEER_NOTE_CONTENT = 'hello from peer mac\n'
const PEER_PROJECT_NEW_CHAT_PROMPT = 'PEER_MAC_NEW_PROJECT_CONVERSATION_PROMPT'

async function capturePageScreenshot(control, filename) {
  await control.command('focusMainWindow', 'body').catch(() => undefined)
  const dataUrl = await control.command('capture', 'body', { timeoutMs: 90_000 })
  const prefix = 'data:image/png;base64,'
  assert.ok(dataUrl.startsWith(prefix), `Screenshot ${filename} did not return PNG data`)
  const path = join(resultDir, filename)
  await writeFile(path, Buffer.from(dataUrl.slice(prefix.length), 'base64'))
  return path
}

async function waitForInputValue(control, selector, expected, message, timeoutMs) {
  await until(
    () => control.command('getValue', selector).catch(() => ''),
    value => value.replaceAll('\\', '/') === expected.replaceAll('\\', '/'),
    message,
    timeoutMs
  )
}

async function findProjectIdByRowText(control, label) {
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  const rowIds = snapshot.testIds
    .filter(id => id.startsWith('project-row-'))
    .map(id => id.slice('project-row-'.length))
  for (const projectId of rowIds) {
    const text = await control
      .command('getText', testId(`project-row-${projectId}`))
      .catch(() => '')
    if (text.includes(label)) return projectId
  }
  return null
}

async function openRemoteProjectDialogForPeer(control, peerDeviceId, timeoutMs) {
  await control.command('clickWhenEnabled', testId('projects-create-button'), { timeoutMs })
  await control.command('click', testId('project-create-remote-option'))
  await control.command('waitFor', testId('standalone-remote-device-select'), {
    visible: true,
    timeoutMs,
  })
  await control.command('select', testId('standalone-remote-device-select'), {
    value: peerDeviceId,
  })
  await control.command('waitFor', testId('remote-project-source-existing'), {
    visible: true,
    timeoutMs,
  })
  await control.command('waitFor', testId('remote-project-source-blank'), {
    visible: true,
    timeoutMs,
  })
}

export async function verifyPeerAppProjectBrowsingAndCreation({
  control,
  rpc,
  peer,
  peerRoute,
  peerProviderId,
  peerModelPrimary,
  openModelMenu,
  closeModelMenu,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  const homeAck = await rpc('runtime.directories.home', {}, peerRoute)
  assert.equal(
    homeAck.ok,
    true,
    `Peer runtime.directories.home failed: ${JSON.stringify(homeAck.error)}`
  )
  const peerHomePath = decode(homeAck.result)?.path
  assert.ok(peerHomePath, 'Peer runtime.directories.home must return a path')

  const existingProjectPath = join(peerHomePath, PEER_EXISTING_PROJECT)
  await Promise.all([
    mkdir(existingProjectPath, { recursive: true }),
    mkdir(join(peerHomePath, 'Projects'), { recursive: true }),
    mkdir(join(peerHomePath, 'Workspace'), { recursive: true }),
  ])
  await writeFile(join(existingProjectPath, PEER_NOTE_FILE), PEER_NOTE_CONTENT, 'utf8')

  const listAck = await rpc('runtime.directories.list', { path: peerHomePath }, peerRoute)
  assert.equal(
    listAck.ok,
    true,
    `Peer runtime.directories.list failed: ${JSON.stringify(listAck.error)}`
  )
  assert.ok(
    decode(listAck.result)?.directories?.includes(PEER_EXISTING_PROJECT),
    'Peer runtime.directories.list must include the existing directory'
  )

  // Security boundary: peer App devices must still reject device.execute_command.
  const execDenied = await rpc(
    'device.execute_command',
    { command_key: 'git_status_porcelain', cwd: existingProjectPath },
    peerRoute
  )
  assert.equal(execDenied.ok, false, 'Peer App device must keep device.execute_command disabled')
  assert.equal(execDenied.error?.code, 'remote_control_disabled')

  // 1. Open "新建项目 -> 云端项目" in Machine A's real Electron UI and select Peer Machine B.
  await openRemoteProjectDialogForPeer(control, peerRoute, workbenchReadyTimeoutMs)
  assert.equal(
    Number(await control.command('getElementCount', testId('remote-project-source-git'))),
    0,
    'Peer App Mac must hide Git clone in remote project creation'
  )
  await capturePageScreenshot(control, 'peer-mac-01-remote-project-dialog.png')

  // 2. Browse Peer Machine B's real directories via "打开已有目录" and open the existing project.
  await control.command('clickWhenEnabled', testId('remote-project-source-existing'), {
    timeoutMs: uiTimeoutMs,
  })
  await waitForInputValue(
    control,
    testId('device-folder-path-input'),
    peerHomePath,
    'Remote folder picker did not load Peer Machine B home directory',
    workbenchReadyTimeoutMs
  )
  await control.command('waitFor', testId('device-folder-directory-list'), {
    text: PEER_EXISTING_PROJECT,
    timeoutMs: workbenchReadyTimeoutMs,
  })
  const entrySelector = `${testId('device-folder-directory-list')} button`
  const entryCount = Number(await control.command('getElementCount', entrySelector))
  const seenEntries = []
  let targetEntrySelector = null
  for (let index = 1; index <= entryCount; index += 1) {
    const candidate = `${entrySelector}:nth-of-type(${index})`
    const text = (await control.command('getText', candidate)).trim()
    seenEntries.push(text)
    if (text === PEER_EXISTING_PROJECT) {
      targetEntrySelector = candidate
      break
    }
  }
  assert.ok(
    targetEntrySelector,
    `Could not locate clickable folder entry for ${PEER_EXISTING_PROJECT}; count=${entryCount}; entries=${JSON.stringify(seenEntries)}; listText=${JSON.stringify(await control.command('getText', testId('device-folder-directory-list')))}`
  )
  await control.command('scrollIntoView', targetEntrySelector)
  await control.command('clickWhenEnabled', targetEntrySelector, { timeoutMs: uiTimeoutMs })
  await capturePageScreenshot(control, 'peer-mac-02-directory-browser.png')

  await control.command('clickWhenEnabled', testId('confirm-device-folder-picker-button'), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId('runtime-project-sortable-list'), {
    text: PEER_EXISTING_PROJECT,
    timeoutMs: workbenchReadyTimeoutMs,
  })

  // 3. Create a brand-new blank project directory on Peer Machine B via "新建空项目".
  await openRemoteProjectDialogForPeer(control, peerRoute, workbenchReadyTimeoutMs)
  await control.command('clickWhenEnabled', testId('remote-project-source-blank'), {
    timeoutMs: uiTimeoutMs,
  })
  await waitForInputValue(
    control,
    testId('device-folder-path-input'),
    peerHomePath,
    'Blank remote project picker did not load Peer Machine B home directory',
    workbenchReadyTimeoutMs
  )
  await control.command('fill', testId('device-folder-name-input'), {
    value: PEER_BLANK_PROJECT,
  })
  await control.command('clickWhenEnabled', testId('confirm-device-folder-picker-button'), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId('runtime-project-sortable-list'), {
    text: PEER_BLANK_PROJECT,
    timeoutMs: workbenchReadyTimeoutMs,
  })
  const blankStats = await stat(join(peerHomePath, PEER_BLANK_PROJECT))
  assert.equal(
    blankStats.isDirectory(),
    true,
    'Blank project directory was not created on Peer Machine B'
  )

  // 4. Verify workspace file tree & file text reading on the newly added peer project.
  const treeAck = await rpc(
    'runtime.workspace.read',
    { root: existingProjectPath, path: existingProjectPath, commandKey: 'workspace_tree' },
    peerRoute
  )
  assert.equal(treeAck.ok, true, JSON.stringify(treeAck.error))
  assert.ok(
    decode(treeAck.result)?.stdout?.entries?.some(entry => entry.name === PEER_NOTE_FILE),
    'Peer project workspace_tree did not list peer-note.txt'
  )
  const fileAck = await rpc(
    'runtime.workspace.read',
    {
      root: existingProjectPath,
      path: existingProjectPath,
      commandKey: 'workspace_read_text_file',
      args: [PEER_NOTE_FILE],
    },
    peerRoute
  )
  assert.equal(fileAck.ok, true, JSON.stringify(fileAck.error))
  assert.equal(decode(fileAck.result)?.stdout?.content, PEER_NOTE_CONTENT)

  // 5. Start a real new conversation inside the newly created peer-Mac project from Machine A's UI.
  const projectId = await until(
    () => findProjectIdByRowText(control, PEER_EXISTING_PROJECT),
    Boolean,
    `Could not find sidebar row for ${PEER_EXISTING_PROJECT}`,
    workbenchReadyTimeoutMs
  )
  await control.command('hover', testId(`project-row-${projectId}`))
  await control.command(
    'clickWhenEnabled',
    `${testId(`project-row-${projectId}`)} ${testId('project-new-conversation-button')}`,
    { timeoutMs: uiTimeoutMs }
  )
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('clickWhenEnabled', testId('workbench-harness-selector'), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command(
    'clickWhenEnabled',
    testId(`workbench-conversation-tool-acp:${peerProviderId}`),
    { timeoutMs: uiTimeoutMs }
  )

  const trigger = await openModelMenu(control, uiTimeoutMs)
  const primaryOption = testId(
    `model-option-acp:${JSON.stringify([peerProviderId, peerModelPrimary])}`
  )
  const advancedToggle = testId('model-advanced-toggle')
  if (
    Number(await control.command('getElementCount', primaryOption, { visible: true })) === 0 &&
    Number(await control.command('getElementCount', advancedToggle, { visible: true })) === 1
  ) {
    await control.command('clickWhenEnabled', advancedToggle)
  }
  await control.command('waitFor', primaryOption, { timeoutMs: workbenchReadyTimeoutMs })
  await control.command('scrollIntoView', primaryOption)
  await control.command('clickWhenEnabled', primaryOption, { timeoutMs: uiTimeoutMs })
  await closeModelMenu(control, trigger)

  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PEER_PROJECT_NEW_CHAT_PROMPT })
  await control.command('clickWhenEnabled', testId('send-message-button'), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} ${testId('message-assistant')}`, {
    text: `PEER_ACP_REPLY[${peerModelPrimary}]: ${PEER_PROJECT_NEW_CHAT_PROMPT}`,
    timeoutMs: workbenchReadyTimeoutMs,
  })
  await capturePageScreenshot(control, 'peer-mac-03-project-and-task-created.png')

  return { peerHomePath, existingProjectPath }
}

export async function verifyRevokedPeerDirectoryAccess({
  rpc,
  peerRoute,
  peerHomePath,
  existingProjectPath,
}) {
  for (const [method, params] of [
    ['runtime.directories.home', {}],
    ['runtime.directories.workspace_root', {}],
    ['runtime.directories.list', { path: peerHomePath }],
    ['runtime.directories.create', { path: join(peerHomePath, 'denied-after-revoke') }],
    ['runtime.workspaces.open', { workspacePath: existingProjectPath }],
  ]) {
    const result = await rpc(method, params, peerRoute)
    assert.equal(result.ok, false, `Revoked peer must reject ${method}`)
    assert.equal(
      result.error?.code,
      'remote_control_disabled',
      `Revoked peer must return remote_control_disabled for ${method}`
    )
  }
}
