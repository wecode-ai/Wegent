import {
  normalizeProjectWorkPreference,
  type NormalizedProjectWorkPreference,
} from '../../../packages/chat-core/src/project-work-preferences'

interface PreferenceStorage {
  read(key: string): Promise<string | null>
  write(key: string, value: string): Promise<void>
}

interface PendingWrite {
  value: NormalizedProjectWorkPreference
  done: Promise<void>
}

export class ProjectWorkPreferences {
  private readonly writes = new Map<string, PendingWrite>()

  constructor(private readonly storage: PreferenceStorage) {}

  pending(key: string) {
    return this.writes.get(key)
  }

  async load(key: string): Promise<NormalizedProjectWorkPreference> {
    const raw = await this.storage.read(key)
    if (raw === null) return normalizeProjectWorkPreference()
    const value = JSON.parse(raw)
    if (
      (value?.executionMode !== 'git_worktree' && value?.executionMode !== 'current_workspace') ||
      !(value.worktreeBranch === null || typeof value.worktreeBranch === 'string')
    ) {
      throw new Error('Invalid project work preference')
    }
    return normalizeProjectWorkPreference(value)
  }

  save(key: string, value: NormalizedProjectWorkPreference): Promise<void> {
    const pending = this.writes.get(key)
    if (pending) {
      pending.value = value
      return pending.done
    }
    const batch: PendingWrite = {
      value,
      done: Promise.resolve().then(() => this.flush(key, batch)),
    }
    this.writes.set(key, batch)
    return batch.done
  }

  private async flush(key: string, batch: PendingWrite) {
    try {
      for (;;) {
        const value = batch.value
        try {
          await this.storage.write(key, JSON.stringify(value))
        } catch (error) {
          if (value === batch.value) throw error
        }
        if (value === batch.value) return
      }
    } finally {
      this.writes.delete(key)
    }
  }
}
