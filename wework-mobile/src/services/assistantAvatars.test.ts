import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { readAssistantAvatar, saveAssistantAvatar } from './assistantAvatars'

const storage = vi.hoisted(() => new Map<string, string>())
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: async (_algorithm: string, value: string) =>
    createHash('sha256').update(value).digest('hex'),
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  getItemAsync: async (key: string) => storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    storage.set(key, value)
  },
}))

describe('mobile assistant avatars', () => {
  it('persists choices independently for every account and assistant', async () => {
    await saveAssistantAvatar('account-a', '@primary', 16)
    await saveAssistantAvatar('account-a', 'editor', 5)
    expect(await readAssistantAvatar('account-a', '@primary')).toBe(16)
    expect(await readAssistantAvatar('account-a', 'editor')).toBe(5)
    expect(await readAssistantAvatar('account-b', '@primary')).toBe(1)
    await expect(saveAssistantAvatar('account-a', 'editor', 17)).rejects.toThrow()
    expect(await readAssistantAvatar('account-a', 'editor')).toBe(5)
  })
})
