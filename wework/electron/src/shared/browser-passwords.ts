export type Login = { username: string; password: string }
export type SavedAccount = { id: string; revision: string; username: string; origin: string }
export type PasswordPreferences = { save: boolean; fill: boolean }
export type AccountCursor = { origin: string; id: string; used: number }
export type AccountPage = { accounts: SavedAccount[]; next?: AccountCursor }
export type VaultView = PasswordPreferences & AccountPage & { paged: boolean }
export type ExcludedPage = { sites: string[]; next?: string; paged: boolean }
export type PasswordPrompt = {
  label: string
  token: string
  origin: string
  error?: boolean
  accounts?: SavedAccount[]
  more?: boolean
  anchor?: { x: number; y: number; width: number; height: number }
  candidate?: { username: string; update: boolean; automatic: boolean }
}

export type PasswordRequest =
  | { action: 'cancel-search'; requestId: number }
  | { action: 'excluded'; after?: string }
  | { action: 'list'; requestId: number; after?: AccountCursor; search?: string }
  | { action: 'clear' }
  | { action: 'more'; token: string }
  | { action: 'preferences'; preferences: PasswordPreferences }
  | { action: 'allow'; origin: string }
  | { action: 'write'; id?: string; revision?: string; origin: string; login: Login }
  | { action: 'delete' | 'reveal' | 'copy'; id: string; revision: string }
  | { action: 'fill'; token: string; id: string; confirmed: boolean }
  | { action: 'save'; token: string; username: string; password?: string }
  | { action: 'dismiss' | 'never'; token: string }

export type PasswordReply = {
  excluded?: ExcludedPage
  view?: VaultView
  password?: string
  error?: 'failed' | 'authentication' | 'duplicate' | 'stale'
}
export type PasswordEvent =
  | PasswordPrompt
  | { reset: true }
  | { closed: string }
  | { blocked: string }
  | { exclusionsChanged: true }
  | { changed: true; preferences?: PasswordPreferences }

export function passwordOrigin(input: string) {
  const url = new URL(input)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid sign-in site')
  return url.origin
}
