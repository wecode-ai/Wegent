import { mobileOperableDevices } from '../domain/deviceOrdering'
import { isPhoneLocalDeviceId } from '../domain/phoneDeviceId'
import type { RuntimeTaskAddress } from '@/types/runtime'
import type { MobileRuntimeCache, RuntimeCacheSnapshot } from './runtimeCache'

const empty = (): RuntimeCacheSnapshot => ({
  allDevicesSelected: false,
  devices: [],
  models: [],
  selectedDeviceId: null,
  workByDevice: {},
})

/** Device-owned local history is independent of the currently authorized Backend. */
export class RuntimeSessionCache {
  constructor(
    private readonly local: Pick<
      MobileRuntimeCache,
      'read' | 'write' | 'preview' | 'revokeDevice'
    > | null,
    private readonly cloud: Pick<
      MobileRuntimeCache,
      'read' | 'write' | 'preview' | 'revokeDevice'
    > | null,
    private readonly scope?: string
  ) {}

  private owns(id: string): boolean {
    return isPhoneLocalDeviceId(id) && Boolean(this.scope && id.endsWith(`:${this.scope}`))
  }

  private forDevice(id: string) {
    return isPhoneLocalDeviceId(id) ? (this.owns(id) ? this.local : null) : this.cloud
  }

  preview(address: RuntimeTaskAddress) {
    return this.forDevice(address.deviceId)?.preview(address)
  }

  private readonly listeners = new Set<(ids: ReadonlySet<string>) => void>()

  subscribeRevocations = (listener: (ids: ReadonlySet<string>) => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  revokeDevices(ids: ReadonlySet<string>) {
    for (const id of ids) this.forDevice(id)?.revokeDevice(id)
    for (const listener of this.listeners) listener(ids)
  }

  async read(): Promise<RuntimeCacheSnapshot> {
    const [local, cloud] = await Promise.all([
      this.local?.read() ?? empty(),
      this.cloud?.read() ?? empty(),
    ])
    const devices = [
      ...local.devices.filter(row => this.owns(row.device_id)),
      ...cloud.devices.filter(row => !isPhoneLocalDeviceId(row.device_id)),
    ]
    const ids = new Set(mobileOperableDevices(devices).map(row => row.device_id))
    return {
      devices,
      models: cloud.models,
      allDevicesSelected: this.cloud ? cloud.allDevicesSelected : false,
      selectedDeviceId:
        cloud.selectedDeviceId && !isPhoneLocalDeviceId(cloud.selectedDeviceId)
          ? cloud.selectedDeviceId
          : local.selectedDeviceId && this.owns(local.selectedDeviceId)
            ? local.selectedDeviceId
            : null,
      workByDevice: Object.fromEntries(
        [
          ...Object.entries(local.workByDevice).filter(([id]) => this.owns(id)),
          ...Object.entries(cloud.workByDevice).filter(([id]) => !isPhoneLocalDeviceId(id)),
        ].filter(([id]) => ids.has(id))
      ),
    }
  }

  async write(snapshot: RuntimeCacheSnapshot): Promise<void> {
    const split = (local: boolean): RuntimeCacheSnapshot => {
      const includes = (id: string) => (local ? this.owns(id) : !isPhoneLocalDeviceId(id))
      return {
        devices: snapshot.devices.filter(row => includes(row.device_id)),
        models: local ? [] : snapshot.models,
        allDevicesSelected: local ? false : snapshot.allDevicesSelected,
        selectedDeviceId:
          snapshot.selectedDeviceId && includes(snapshot.selectedDeviceId)
            ? snapshot.selectedDeviceId
            : null,
        workByDevice: Object.fromEntries(
          Object.entries(snapshot.workByDevice).filter(([id]) => includes(id))
        ),
      }
    }
    await Promise.all([this.local?.write(split(true)), this.cloud?.write(split(false))])
  }
}
