import { createHttpClient } from '@/api/http'
import { createSmartAppsApi, type SmartAppMarketplaceItem } from '@/api/smartApps'
import { harnessAppsApi, type HarnessAppInstallation } from '@/api/local/harnessApps'
import { InvalidServiceInput, type ServiceRequest } from '@/desktop/workbenchService'
import { listLocalHarnessModelOptions } from '@/features/local-harness/localHarnessModels'
import { createHarnessAppManagementSource } from './harnessAppManagementSource'
import { notifyHarnessAppInstallationsChanged } from './harnessAppInstallationsChanged'
import { getHarnessAppTabState, subscribeHarnessAppTab } from './harnessAppLaunchState'
import {
  importSmartAppPackage,
  installMarketplaceSmartApp,
  prepareMarketplaceSmartApp,
} from './smartAppOperations'
import type { AppControlInput } from './SmartAppControl'

type Current = () => AppControlInput
type Verify = () => Promise<void>
const lifecycle = {
  action: { enum: ['start', 'stop', 'uninstall', 'install'] },
  archivePath: {
    type: 'string',
    description: 'Local ZIP for install only. Target its manifest name.',
  },
}
const marketplace = {
  action: { enum: ['install'] },
  modelKey: { type: 'string' },
  releaseId: { type: 'integer' },
}
function invalid(): never {
  throw new InvalidServiceInput('Invalid app action or target')
}
function summary(app: HarnessAppInstallation) {
  return {
    id: app.id,
    name: app.manifest.displayName,
    version: app.manifest.version,
    source: app.source,
    modelKey: app.modelKey,
    state: app.state,
  }
}
function listing(item: SmartAppMarketplaceItem) {
  return {
    id: String(item.id),
    name: item.displayName,
    version: item.version,
    releaseId: item.latestReleaseId,
    scanStatus: item.scanStatus,
  }
}
async function models(current: Current) {
  const { data } = await current().services.modelApi.listModels()
  return listLocalHarnessModelOptions('opencode', data)
}
// Page only public metadata. An initial read always starts a fresh snapshot.
// Actions re-read the selected release and model through the owning services.
function pages<T>() {
  const snapshots = new WeakMap<object, { expires: number; rows: T[] }>()
  return async (owner: object, offset: number, load: () => Promise<T[]>) => {
    let snapshot = snapshots.get(owner)
    if (!offset || !snapshot || snapshot.expires <= Date.now()) {
      const rows = await load()
      snapshot = { rows, expires: Date.now() + 60000 }
      snapshots.set(owner, snapshot)
    }
    const { rows } = snapshot
    return {
      items: rows.slice(offset, offset + 25),
      nextOffset: offset + 25 < rows.length ? offset + 25 : null,
    }
  }
}
const marketPage = pages<ReturnType<typeof listing>>()
const modelPage = pages<{ key: string; label: string }>()

async function market(
  { target, offset = 0, patch }: ServiceRequest,
  current: Current,
  verify: Verify
) {
  const connection = current().connection
  const token = connection?.token
  const baseUrl = connection?.apiBaseUrl
  if (!connection?.isConnected || !baseUrl || !token) throw new Error('Marketplace disconnected')
  const api = createSmartAppsApi(
    createHttpClient({ baseUrl, getToken: () => token, redirectOnUnauthorized: false }),
    baseUrl
  )
  if (!target && !patch) {
    return marketPage(connection, offset, async () =>
      (await api.listMarketplace()).items.map(listing)
    )
  }
  const id = Number(target)
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== target) invalid()
  const item = await api.getItem(id)
  if (!patch) return listing(item)
  const { modelKey } = patch
  if (
    patch.action !== 'install' ||
    Object.keys(patch).length !== 3 ||
    item.scanStatus !== 'passed' ||
    patch.releaseId !== item.latestReleaseId ||
    typeof modelKey !== 'string' ||
    !(await models(current)).some(option => option.key === modelKey)
  )
    invalid()
  await verify()
  const prepared = await prepareMarketplaceSmartApp(api, item, 'install')
  await verify()
  return summary(await installMarketplaceSmartApp(prepared, modelKey))
}

function start(app: HarnessAppInstallation, launch: () => void) {
  return new Promise<ReturnType<typeof summary>>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      unsubscribe()
    }
    const observe = () => {
      const { installation, launch } = getHarnessAppTabState(app.id)
      if (installation?.state === 'running' && !launch) {
        finish()
        resolve(summary(installation))
      } else if (launch?.status === 'failed') {
        finish()
        reject(new Error('App launch failed'))
      }
    }
    const unsubscribe = subscribeHarnessAppTab(app.id, observe)
    const timer = setTimeout(() => {
      finish()
      reject(new Error('Launch pending'))
    }, 45000)
    try {
      const previous = getHarnessAppTabState(app.id).launch
      launch()
      if (previous?.status === 'failed' && getHarnessAppTabState(app.id).launch === previous)
        previous.retry()
      observe()
    } catch (error) {
      finish()
      reject(error)
    }
  })
}
async function read(id: string) {
  const [app] = await harnessAppsApi.list(id)
  return app
}
async function manage(
  { target, patch, offset = 0 }: ServiceRequest,
  current: Current,
  verify: Verify,
  confirm: (id: string, linked: boolean) => Promise<boolean>
) {
  if (!target) {
    if (patch) invalid()
    const page = await modelPage(current().services, offset, async () =>
      (await models(current)).map(({ key, label }) => ({ key, label }))
    )
    return { models: page.items, nextOffset: page.nextOffset }
  }
  if (patch?.action === 'install') {
    const path = patch.archivePath
    if (
      Object.keys(patch).length !== 2 ||
      typeof path !== 'string' ||
      !path.toLowerCase().endsWith('.zip')
    )
      invalid()
    await verify()
    return summary(
      await importSmartAppPackage(path, async preview => {
        if (preview.manifest?.name !== target) invalid()
        await verify()
      })
    )
  }
  const app = await read(target)
  if (!patch) return app ? summary(app) : { id: target, installed: false }
  if (!app || Object.keys(patch).length !== 1) invalid()
  const action = patch.action
  if (action !== 'start' && action !== 'stop' && action !== 'uninstall') invalid()
  if (action === 'uninstall') {
    await verify()
    if (!(await confirm(app.id, app.source === 'linked'))) return { id: app.id, cancelled: true }
  }
  const modelOptions = action === 'start' ? await models(current) : []
  await verify()
  const { tabs, services, t } = current()
  const source = createHarnessAppManagementSource({
    workspaceTabs: tabs,
    services,
    t,
    modelOptions,
    installations: [app],
    onBusyChange: () => {},
    onError: () => {},
    onRefresh: async () => {},
  })
  if (action === 'start') {
    if (!source.hasSelectedModel(app)) invalid()
    return start(app, () => source.start(app))
  }
  const stopped = await source.stop(app, false, async () => {
    await verify()
    if (action === 'uninstall') return harnessAppsApi.delete(target, false, app)
    await harnessAppsApi.stop(target)
    return undefined
  })
  if (!stopped) throw new Error('Could not stop app')
  if (action === 'stop') {
    notifyHarnessAppInstallationsChanged({ type: 'stopped', installationId: target })
    return { id: target, state: 'installed' }
  }
  notifyHarnessAppInstallationsChanged({ type: 'removed', installationId: target })
  return { id: target, installed: false }
}

export async function controlApp(
  scope: 'app_market' | 'app_lifecycle',
  args: ServiceRequest,
  current: Current,
  verify: Verify,
  confirm: (id: string, linked: boolean) => Promise<boolean>
) {
  if (scope === 'app_market')
    return { schema: marketplace, settings: await market(args, current, verify) }
  return { schema: lifecycle, settings: await manage(args, current, verify, confirm) }
}
