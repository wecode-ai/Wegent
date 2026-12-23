export interface Provider {
  id: string
  displayName: string
  resourceKinds: string[]
  resourceLabels?: Record<string, string>
  resourceQuerySchema?: unknown
  availability: { status: string }
}

export interface Resource {
  providerId?: string
  profile: string
  kind: string
  id: string
  name: string
  scope?: string
  accountId?: string
}

export interface Directory {
  devices(): Promise<{ device_id: string; name: string; status: string }[]>
  providers(device: string): Promise<{ items: Provider[] }>
  resources(
    device: string,
    providerId: string,
    kind: string,
    query: string,
    cursor?: string
  ): Promise<{
    items: Resource[]
    nextCursor?: string
    hasMore?: boolean
    availability?: { status: string }
  }>
}

export interface Grant {
  id: string
  actor: number
  name: string
  device: string
  provider: string
  kind: string
  allowSend: number
}

export type Manage = <T>(projectId: string, input: Record<string, unknown>) => Promise<T>
