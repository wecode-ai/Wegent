import { digestStringAsync, CryptoDigestAlgorithm } from 'expo-crypto'
import * as SecureStore from 'expo-secure-store'

const avatarCount = 16

async function avatarKey(scope: string, roleId: string) {
  const digest = await digestStringAsync(
    CryptoDigestAlgorithm.SHA256,
    JSON.stringify([scope, roleId])
  )
  return `wework.mobile.assistant-avatar.v1.${digest}`
}

export async function readAssistantAvatar(scope: string, roleId: string): Promise<number> {
  const value = Number(await SecureStore.getItemAsync(await avatarKey(scope, roleId)))
  return Number.isInteger(value) && value >= 1 && value <= avatarCount ? value : 1
}

export async function saveAssistantAvatar(scope: string, roleId: string, avatar: number) {
  if (!Number.isInteger(avatar) || avatar < 1 || avatar > avatarCount)
    throw new Error('无效的助理头像')
  await SecureStore.setItemAsync(await avatarKey(scope, roleId), String(avatar), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  })
}
