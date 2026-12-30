export type MacPermissionMode =
  | 'unsupported'
  | 'accessibility'
  | 'device-control'
  | 'app-protection'

/** Use the macOS product version, not the Darwin kernel release. Cua requires macOS 13. */
export function macPermissionMode(version: string): MacPermissionMode {
  const parts = version.split('.')
  if (parts.length > 3 || parts.some(part => !/^(0|[1-9]\d{0,2})$/.test(part))) return 'unsupported'
  const [major, minor = 0] = parts.map(Number)
  if (major < 13) return 'unsupported'
  if (major < 27) return 'accessibility'
  if (major === 27 && minor < 3) return 'device-control'
  return 'app-protection'
}
