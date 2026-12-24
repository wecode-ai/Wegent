export function isPhoneLocalDeviceId(deviceId: unknown): boolean {
  return typeof deviceId === 'string' && deviceId.startsWith('mobile-local:')
}
