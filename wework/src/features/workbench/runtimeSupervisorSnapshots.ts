import type {
  RuntimeSupervisorState,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
} from '@/types/api'
import { updateRuntimeWorkTask } from './workbenchRuntimeHelpers'
import { getRuntimeTaskLifecycleKey } from './runtimeTaskLifecycle/RuntimeTaskMachine'

/** Preserve only events that arrived after a snapshot request began. */
export class RuntimeSupervisorSnapshots {
  private revision = 0
  private updates = new Map<
    string,
    {
      revision: number
      address: RuntimeTaskAddress
      supervisor: RuntimeSupervisorState | null
    }
  >()

  capture(): number {
    return this.revision
  }

  update(address: RuntimeTaskAddress, supervisor: RuntimeSupervisorState | null): void {
    this.updates.set(getRuntimeTaskLifecycleKey(address), {
      revision: ++this.revision,
      address,
      supervisor,
    })
  }

  getNewerUpdate(address: RuntimeTaskAddress, requestRevision: number) {
    const update = this.updates.get(getRuntimeTaskLifecycleKey(address))
    return update && update.revision > requestRevision ? update : undefined
  }

  preserve(work: RuntimeWorkListResponse, requestRevision: number): RuntimeWorkListResponse {
    if (requestRevision >= this.revision) return work

    let next = work
    for (const update of this.updates.values()) {
      if (update.revision > requestRevision) {
        next = updateRuntimeWorkTask(next, update.address, { supervisor: update.supervisor })
      }
    }
    return next
  }

  clear(): void {
    this.updates.clear()
  }
}
