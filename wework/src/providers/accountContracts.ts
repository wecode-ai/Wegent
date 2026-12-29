export interface RuntimeProviderAccount {
  id: string
  accountType: string
  email: string | null
  planType: string | null
  createdAt: number
  lastUsedAt: number
}

export interface RuntimeProviderAccounts {
  activeAccountId: string | null
  accounts: RuntimeProviderAccount[]
}
