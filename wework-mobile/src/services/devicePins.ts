import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto'
import * as SecureStore from 'expo-secure-store'

// Pinning is a device-strip preference. Never rewrite the conversation cache for a pin.
export async function devicePinStore(scope: string) {
  const key =
    'wework.mobile.device-pins.v1.' + (await digestStringAsync(CryptoDigestAlgorithm.SHA256, scope))
  const raw = await SecureStore.getItemAsync(key)
  const stored: unknown = raw ? JSON.parse(raw) : []
  if (!Array.isArray(stored) || !stored.every(id => typeof id === 'string'))
    throw new Error('设备置顶设置无效')
  const pins = new Set<string>(stored)
  return {
    pins,
    save: (next: ReadonlySet<string>) =>
      SecureStore.setItemAsync(key, JSON.stringify([...next]), {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      }),
  }
}
